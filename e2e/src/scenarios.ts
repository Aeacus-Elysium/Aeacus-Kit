/**
 * Every buyer-facing outcome of Aeacus, run against a live network: real HTTP between the agent, the seller,
 * the facilitator and the verifier, and real transactions on the chain. The same runner drives the local
 * dress rehearsal (`pnpm e2e:devnet`) and a deployment on Elysium (`pnpm e2e:elysium`).
 *
 *   exact-allow    paid at once; the verifier signs ALLOW; the pact reads `paid`
 *   exact-refund   the delivery misses its condition; DENY; the seller's refund vault repays the buyer, once
 *   escrow-allow   cap locked; ALLOW recorded on-chain through the facilitator; the seller settles
 *   escrow-deny    DENY recorded on-chain; anyone releases; the buyer gets the cap back
 *   escrow-silence no verdict by the deadline; the silence policy (refund) lets anyone release
 *
 * Conditions are `json.schema`, which the verifier decides without a model, so a run needs no LLM key.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { isAddressEqual, type Hex, type PublicClient, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createAeacus, readOffer, readPact as readStatus, rpcPactReader, type Aeacus, type Pact } from "@aeacus/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair, type VerdictOutput } from "@aeacus/adapters";
import { fromUnits, toUnits, type NetworkConfig } from "@aeacus/core";
import { aeacusRefundVaultAbi, aeacusSellerRegistryAbi, erc20Abi, PactState, readPact } from "@aeacus/contracts-client";
import { submitPactCall } from "@aeacus/contracts-client/submit";
import { handleAutoSettle, handleRefund, pactHono, sellerChain, type PactRouteOptions, type SellerConfig } from "@aeacus/seller";

export interface LiveEnv {
  network: NetworkConfig;
  publicClient: PublicClient;
  transport?: Transport;
  facilitatorApiKey?: string;
  verifierUrl: string;
  verifierAddress: Hex;
  /** Holds USDC (at least 1); needs no gas. */
  buyerKey: Hex;
  /** The seller's payout key: holds gas, and USDC for its refund float (at least 0.2). */
  sellerKey: Hex;
  /** Signs delivery receipts; published in the seller registry by `prepare` when it is not already. */
  deliveryKey: Hex;
  /** Makes bytes fetchable under the verifier's evidence bucket. */
  publishEvidence(bytes: Uint8Array): Promise<{ uri: string; sha256: string }>;
  /** Moves the chain clock (devnet). Without it, the silence scenario waits in real time. */
  advance?(seconds: number): Promise<void>;
  log(msg: string): void;
}

export interface ScenarioResult {
  name: string;
  pactId: string;
  outcome: string;
  txs: string[];
}

const PRICE = { exact: "0.05", escrow: "0.1" };
const GOOD = { answer: 42 };
const BAD = { answer: "forty-two" };
const condition = { kind: "json.schema", schema: { type: "object", required: ["answer"], properties: { answer: { type: "integer" } } }, maxBytes: 1024 };
const SILENCE_SECONDS = 30;

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`e2e: ${message}`);
}

/** The seller as a real HTTP server on 127.0.0.1: the routes every scenario buys from. */
async function startSeller(env: LiveEnv): Promise<{ base: string; server: Server }> {
  const config: SellerConfig = {
    network: env.network.network,
    chainId: env.network.chainId,
    sellerAddress: privateKeyToAccount(env.sellerKey).address,
    deliveryKey: env.deliveryKey,
    verifierAddress: env.verifierAddress,
    verifierUrl: env.verifierUrl,
    usdc: env.network.usdc,
    pactContract: env.network.pactContract,
    ...(env.network.refundVault ? { refundVault: env.network.refundVault } : {}),
    facilitatorUrl: env.network.facilitatorUrl,
    ...(env.facilitatorApiKey ? { facilitatorApiKey: env.facilitatorApiKey } : {}),
  };
  const exact: PactRouteOptions<unknown> = { mode: "exact-refund", price: PRICE.exact, asset: "USDC", condition: () => condition, refundWindowSeconds: 86_400 };
  const escrow = (verdictSeconds: number): PactRouteOptions<unknown> => ({
    mode: "escrow",
    price: PRICE.escrow,
    asset: "USDC",
    condition: () => condition,
    refundWindowSeconds: 0,
    silence: "refund",
    deadlines: { verdictSeconds, settleSeconds: verdictSeconds + 3600 },
  });
  const app = new Hono();
  const route = (path: string, options: PactRouteOptions<unknown>, body: object) => {
    app.use(path, pactHono(options, config));
    app.post(path, (c) => c.json(body));
  };
  route("/exact-good", exact, GOOD);
  route("/exact-bad", exact, BAD);
  route("/escrow-good", escrow(900), GOOD);
  route("/escrow-bad", escrow(900), BAD);
  route("/escrow-silent", escrow(SILENCE_SECONDS), GOOD);
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/** Publishes the seller's delivery key and puts a refund float in the vault, when they are not there yet. */
export async function prepare(env: LiveEnv): Promise<void> {
  const seller = privateKeyToAccount(env.sellerKey);
  const chain = sellerChain({ chainId: env.network.chainId, rpcUrl: env.network.rpcUrl, account: seller, ...(env.transport ? { transport: env.transport } : {}) });
  const send = async (address: string, abi: readonly unknown[], functionName: string, args: readonly unknown[]) => {
    const hash = await chain.wallet.writeContract({ address: address as Hex, abi, functionName, args } as never);
    const r = await chain.publicClient.waitForTransactionReceipt({ hash });
    check(r.status === "success", `${functionName} ${hash} reverted`);
    return hash;
  };
  const registry = env.network.sellerRegistry;
  check(registry, "SELLER_REGISTRY_ADDRESS is needed");
  const delivery = privateKeyToAccount(env.deliveryKey).address;
  const published = await env.publicClient.readContract({ address: registry as Hex, abi: aeacusSellerRegistryAbi, functionName: "deliveryKeyOf", args: [seller.address] });
  if (!isAddressEqual(published, delivery)) {
    env.log(`publishing delivery key ${delivery}`);
    await send(registry, aeacusSellerRegistryAbi, "setDeliveryKey", [delivery]);
  }
  const vault = env.network.refundVault;
  check(vault, "REFUND_VAULT_ADDRESS is needed");
  const [balance, refunder, window] = await env.publicClient.readContract({ address: vault as Hex, abi: aeacusRefundVaultAbi, functionName: "merchants", args: [seller.address] });
  if (balance < toUnits("0.1")) {
    env.log("funding the refund float with 0.2 USDC");
    await send(env.network.usdc, erc20Abi, "approve", [vault, toUnits("0.2")]);
    await send(vault, aeacusRefundVaultAbi, "deposit", [seller.address, toUnits("0.2")]);
  }
  if (!isAddressEqual(refunder, seller.address) || window < 86_400n) {
    await send(vault, aeacusRefundVaultAbi, "setRefundPolicy", [seller.address, 86_400]);
  }
}

export async function runScenarios(env: LiveEnv): Promise<ScenarioResult[]> {
  await prepare(env);
  const { base, server } = await startSeller(env);
  const results: ScenarioResult[] = [];
  const seller = privateKeyToAccount(env.sellerKey);
  const wallet = new WalletKeypair(env.buyerKey);
  const verifier = new VerifierWitness({ verifierUrl: env.verifierUrl, verifierAddress: env.verifierAddress });
  const agent: Aeacus = createAeacus({
    network: env.network,
    wallet,
    verifierUrl: env.verifierUrl,
    publicClient: env.publicClient,
    adapters: { discovery: new DiscoveryBazaar({ listings: [] }), reputation: new ReputationIdentity(), gate: new GateManual({ maxAutoApproveAmount: "0.5" }), verifier },
  });
  const usdc = async (who: string) => env.publicClient.readContract({ address: env.network.usdc as Hex, abi: erc20Abi, functionName: "balanceOf", args: [who as Hex] });
  const submit = { facilitatorUrl: env.network.facilitatorUrl, network: `eip155:${env.network.chainId}`, ...(env.facilitatorApiKey ? { apiKey: env.facilitatorApiKey } : {}) };
  const runId = Date.now().toString(36);

  const buy = async (path: string): Promise<Pact> => {
    const offer = await readOffer(`${base}${path}`);
    return agent.buy({ ...offer.listing, verifier: env.verifierAddress }, { condition: offer.condition, idempotencyKey: `e2e-${runId}-${path}` });
  };
  const verdict = async (pact: Pact): Promise<VerdictOutput> => {
    const evidence = await env.publishEvidence(pact.body);
    check(evidence.sha256 === createHash("sha256").update(pact.body).digest("hex"), "the evidence store changed the bytes");
    return verifier.requestVerdict({ terms: pact.terms, evidence: [{ ...evidence, mimeType: "application/json" }], ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}) });
  };
  // The verifier records every escrow verdict on-chain itself (and releases a DENY to the buyer) through the
  // facilitator; the scenarios check it did, and only submit the attestation themselves if it says it could not.
  const record = async (out: VerdictOutput, pactId: string) => {
    if (out.onChain?.recorded) return out.onChain.recorded;
    const signed = out.attestation as { attestation: never; signature: string } | undefined;
    check(signed, "an escrow verdict carries an attestation");
    env.log(`the verifier did not record ${pactId} (${out.onChain?.error ?? "no onChain outcome"}); submitting the attestation`);
    return (await submitPactCall({ function: "recordVerdict", pactId, attestation: signed.attestation, signature: signed.signature }, submit)).transaction;
  };
  const state = async (pactId: string) => (await readPact(env.publicClient, env.network.pactContract, pactId))?.state;

  try {
    // exact-allow
    {
      const before = await usdc(seller.address);
      const pact = await buy("/exact-good");
      const out = await verdict(pact);
      check(out.verdict === "ALLOW", `exact-allow: expected ALLOW, got ${out.verdict}`);
      check((await state(pact.terms.pactId)) === PactState.Paid, "exact-allow: the pact should read paid");
      check((await usdc(seller.address)) - before === toUnits(PRICE.exact), "exact-allow: the seller should hold the price");
      results.push({ name: "exact-allow", pactId: pact.terms.pactId, outcome: `ALLOW; seller paid ${PRICE.exact}`, txs: [pact.paymentTx ?? ""] });
      env.log(`exact-allow ✓ ${pact.terms.pactId}`);
    }
    // exact-refund
    {
      const buyerBefore = await usdc(wallet.address());
      const pact = await buy("/exact-bad");
      const out = await verdict(pact);
      check(out.verdict === "DENY", `exact-refund: expected DENY, got ${out.verdict}`);
      const chain = sellerChain({ chainId: env.network.chainId, rpcUrl: env.network.rpcUrl, account: seller, ...(env.transport ? { transport: env.transport } : {}) });
      const refund = await handleRefund({ pactId: pact.terms.pactId, price: PRICE.exact, verdict: "deny" }, { refundVault: env.network.refundVault!, merchant: seller.address, chain });
      check(refund.refunded, `exact-refund: the refund did not land: ${refund.error}`);
      check((await usdc(wallet.address())) === buyerBefore, "exact-refund: the buyer should be whole again");
      const again = await handleRefund({ pactId: pact.terms.pactId, price: PRICE.exact, verdict: "deny" }, { refundVault: env.network.refundVault!, merchant: seller.address, chain });
      check(!again.refunded, "exact-refund: a second refund must not pay");
      results.push({ name: "exact-refund", pactId: pact.terms.pactId, outcome: `DENY; ${refund.refundAmount} refunded from the vault`, txs: [pact.paymentTx ?? "", refund.txHash ?? ""] });
      env.log(`exact-refund ✓ ${pact.terms.pactId}`);
    }
    // escrow-allow
    {
      const before = await usdc(seller.address);
      const pact = await buy("/escrow-good");
      check((await state(pact.terms.pactId)) === PactState.Funded, "escrow-allow: the cap should be locked");
      const out = await verdict(pact);
      check(out.verdict === "ALLOW", `escrow-allow: expected ALLOW, got ${out.verdict}`);
      const recorded = await record(out, pact.terms.pactId);
      check(out.onChain?.recorded, `escrow-allow: the verifier should record the ALLOW itself (${out.onChain?.error ?? "no onChain outcome"})`);
      check((await state(pact.terms.pactId)) === PactState.Allowed, "escrow-allow: the verdict should be recorded");
      const now = Number((await env.publicClient.getBlock()).timestamp);
      const settled = await handleAutoSettle(
        { pactId: pact.terms.pactId, verdict: "allow", allowedAmount: out.amount },
        { chainId: env.network.chainId, pactContract: env.network.pactContract, facilitator: { ...submit, signer: seller }, now: () => now },
      );
      check(settled.settled, "escrow-allow: the seller should settle");
      check((await state(pact.terms.pactId)) === PactState.Settled, "escrow-allow: the pact should read settled");
      check((await usdc(seller.address)) - before === toUnits(PRICE.escrow), "escrow-allow: the seller should hold the cap");
      results.push({ name: "escrow-allow", pactId: pact.terms.pactId, outcome: `ALLOW recorded; settled for ${out.amount}`, txs: [pact.paymentTx ?? "", recorded, settled.txHash ?? ""] });
      env.log(`escrow-allow ✓ ${pact.terms.pactId}`);
    }
    // escrow-deny
    {
      const buyerBefore = await usdc(wallet.address());
      const pact = await buy("/escrow-bad");
      const out = await verdict(pact);
      check(out.verdict === "DENY", `escrow-deny: expected DENY, got ${out.verdict}`);
      const recorded = await record(out, pact.terms.pactId);
      check(out.onChain?.recorded, `escrow-deny: the verifier should record the DENY itself (${out.onChain?.error ?? "no onChain outcome"})`);
      const released = out.onChain?.released ?? (await submitPactCall({ function: "release", pactId: pact.terms.pactId }, submit)).transaction;
      check(out.onChain?.released, "escrow-deny: the verifier should release the escrow to the buyer");
      check((await state(pact.terms.pactId)) === PactState.Released, "escrow-deny: the pact should read released");
      check((await usdc(wallet.address())) === buyerBefore, "escrow-deny: the buyer should have the cap back");
      results.push({ name: "escrow-deny", pactId: pact.terms.pactId, outcome: `DENY recorded; ${PRICE.escrow} released to the buyer`, txs: [pact.paymentTx ?? "", recorded, released] });
      env.log(`escrow-deny ✓ ${pact.terms.pactId}`);
    }
    // escrow-silence
    {
      const buyerBefore = await usdc(wallet.address());
      const pact = await buy("/escrow-silent");
      const reader = rpcPactReader({ network: env.network, publicClient: env.publicClient });
      const early = await readStatus(reader, pact.terms.pactId);
      check(early.found && !early.release.now, "escrow-silence: release must not open before the deadline");
      const tooEarly = await submitPactCall({ function: "release", pactId: pact.terms.pactId }, submit).then(() => true, () => false);
      check(!tooEarly, "escrow-silence: the facilitator must refuse an early release");
      if (env.advance) await env.advance(SILENCE_SECONDS + 1);
      else await new Promise((r) => setTimeout(r, (SILENCE_SECONDS + 15) * 1000));
      const late = await readStatus(reader, pact.terms.pactId);
      check(late.found && late.release.now, `escrow-silence: release should open after the deadline (${late.found ? late.release.why : "not found"})`);
      const released = (await submitPactCall({ function: "release", pactId: pact.terms.pactId }, submit)).transaction;
      check((await usdc(wallet.address())) === buyerBefore, "escrow-silence: the buyer should have the cap back");
      results.push({ name: "escrow-silence", pactId: pact.terms.pactId, outcome: `no verdict; ${PRICE.escrow} released to the buyer`, txs: [pact.paymentTx ?? "", released] });
      env.log(`escrow-silence ✓ ${pact.terms.pactId}`);
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
  env.log(`buyer ends with ${fromUnits(await usdc(wallet.address()))} USDC; seller with ${fromUnits(await usdc(seller.address))} USDC`);
  return results;
}
