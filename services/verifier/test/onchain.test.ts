/**
 * The whole verdict path on the real contracts: an agent buys through the seller paywall, the real verifier
 * (its app, chain checks, pipeline and key) judges the delivery, its EIP-712 attestation is recorded by
 * `AeacusPact.recordVerdict` through the facilitator, and the pact settles or is released on that verdict.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { VerdictAttestation } from "@aeacus/core";
import { aeacusSellerRegistryAbi, PactState, readPact } from "@aeacus/contracts-client";
import { submitPactCall } from "@aeacus/contracts-client/submit";
import { clearTerminalPacts, handleAutoSettle, pactHono, type PactRouteOptions, type SellerConfig } from "@aeacus/seller";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair, type SellerListing } from "@aeacus/adapters";
import { createAeacus, type Aeacus, type Pact } from "@aeacus/agent";
import { envelopeSignerFromKey } from "@witness/core";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startLocalStack, type LocalStack } from "../../../packages/testing/src/stack.ts";
import { checkTermsAgainstChain, rpcChainReader, type ChainReader } from "../src/chain-terms.ts";
import { createApp } from "../src/server.ts";
import { runPipeline } from "../src/pipeline.ts";
import { MemoryVerdictStore } from "../src/store.ts";
import { clearIssuedAttestations } from "../src/sign.ts";
import { submit } from "../src/submit.ts";

const BODY = "the translated file";
const bodyBytes = new TextEncoder().encode(BODY);
const bodySha = createHash("sha256").update(bodyBytes).digest("hex");

let stack: LocalStack;
let reader: ChainReader;
let sellerApp: Hono;
let verifierApp: Hono;
let seller: { key: `0x${string}`; address: `0x${string}` };
let served = BODY;
const deliveryKey = generatePrivateKey();

const escrow: PactRouteOptions<unknown> = { mode: "escrow", price: "2", asset: "USDC", condition: () => ({ kind: "file.sha256", sha256: bodySha }), refundWindowSeconds: 0 };

const sellerFetch: typeof fetch = async (input, init) => sellerApp.request(new URL(String(input)).pathname, init);
const verifierFetch: typeof fetch = async (input, init) => verifierApp.request(String(input).replace("https://verifier.test", ""), init);

beforeAll(async () => {
  stack = await startLocalStack();
  const s = await stack.chain.newAccount();
  seller = { key: s.key, address: s.account.address };
  const cfg: SellerConfig = {
    network: "local",
    sellerAddress: seller.address,
    deliveryKey,
    verifierAddress: stack.chain.verifier,
    verifierUrl: "https://verifier.test",
    usdc: stack.chain.addresses.usdc,
    pactContract: stack.chain.addresses.pactContract,
    facilitatorUrl: stack.facilitatorUrl,
  };
  sellerApp = new Hono();
  sellerApp.use("/file", pactHono(escrow, cfg));
  sellerApp.post("/file", (c) => c.text(served));
  // The seller publishes its delivery key, from its own address.
  const hash = await stack.chain.walletFor(s.account).writeContract({
    address: stack.chain.addresses.sellerRegistry,
    abi: aeacusSellerRegistryAbi,
    functionName: "setDeliveryKey",
    args: [privateKeyToAccount(deliveryKey).address],
  });
  await stack.chain.publicClient.waitForTransactionReceipt({ hash });

  reader = rpcChainReader({
    chainId: stack.chain.chainId,
    rpcUrl: "http://127.0.0.1",
    pactContract: stack.chain.addresses.pactContract,
    sellerRegistry: stack.chain.addresses.sellerRegistry,
    publicClient: stack.chain.publicClient,
  });
  const signer = envelopeSignerFromKey(stack.chain.verifierKey);
  verifierApp = createApp({
    signer,
    store: new MemoryVerdictStore(),
    checkTerms: (terms, milestone) => checkTermsAgainstChain(terms, milestone, reader, signer.address),
    pipeline: async (input) =>
      runPipeline(input, { signer, evidenceLoader: async () => new TextEncoder().encode(served), issuedAt: await reader.now(), envelopeBaseUrl: "https://verifier.test" }),
  });
}, 60_000);
afterAll(async () => stack?.close());
beforeEach(() => {
  clearTerminalPacts();
  clearIssuedAttestations();
});

function agent(wallet: WalletKeypair): { pw: Aeacus; verifier: VerifierWitness } {
  const verifier = new VerifierWitness({ verifierUrl: "https://verifier.test", verifierAddress: stack.chain.verifier, fetchImpl: verifierFetch });
  const listing: SellerListing = { resourceUrl: "https://seller.test/file", seller: seller.address, mode: "escrow", price: "2", verifier: stack.chain.verifier, refundWindowSeconds: 0 };
  const pw = createAeacus({
    network: {
      network: "local",
      chainId: stack.chain.chainId,
      rpcUrl: "http://127.0.0.1",
      usdc: stack.chain.addresses.usdc,
      permit2: stack.chain.addresses.permit2,
      pactContract: stack.chain.addresses.pactContract,
      receiptAnchor: stack.chain.addresses.receiptAnchor,
      facilitatorUrl: stack.facilitatorUrl,
    },
    wallet,
    verifierUrl: "https://verifier.test",
    publicClient: stack.chain.publicClient,
    fetchImpl: sellerFetch,
    adapters: { discovery: new DiscoveryBazaar({ listings: [listing] }), reputation: new ReputationIdentity(), gate: new GateManual({ maxAutoApproveAmount: "5" }), verifier },
  });
  return { pw, verifier };
}

async function buyAndJudge(): Promise<{ pact: Pact; attestation: VerdictAttestation; signature: string; buyer: `0x${string}`; verdict: string }> {
  const wallet = new WalletKeypair();
  await stack.chain.mintUsdc(wallet.address(), "10");
  const { pw, verifier } = agent(wallet);
  const [listing] = await pw.find({ query: "" });
  const pact = await pw.buy(listing!, { condition: { kind: "file.sha256", sha256: bodySha }, idempotencyKey: crypto.randomUUID() });
  // The evidence is what the seller actually delivered (and signed for), as an honest buyer submits it.
  const deliveredSha = createHash("sha256").update(pact.body).digest("hex");
  const out = await verifier.requestVerdict({ terms: pact.terms, evidence: [{ uri: "https://bucket.test/file", sha256: deliveredSha, mimeType: "text/plain" }], deliveryReceipt: pact.deliveryReceipt });
  const { attestation, signature } = out.attestation as { attestation: VerdictAttestation; signature: string };
  return { pact, attestation, signature, buyer: wallet.address(), verdict: out.verdict };
}

describe("verdicts on-chain", () => {
  it("ALLOW: the contract accepts the verifier's attestation, and the seller settles for the allowed amount", async () => {
    served = BODY;
    const { pact, attestation, signature, buyer, verdict } = await buyAndJudge();
    expect(verdict).toBe("ALLOW");
    expect(attestation.amount).toBe("2000000");

    const tx = await submit(pact.terms.pactId, "recordVerdict", { facilitatorUrl: stack.facilitatorUrl, network: stack.network, attestation, signature });
    expect(tx).toMatch(/^0x[0-9a-f]{64}$/);
    const onChain = await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pact.terms.pactId);
    expect(onChain).toMatchObject({ state: PactState.Allowed, allowedAmount: 2_000_000n });
    expect(onChain!.envelopeHash.slice(2)).toBe(attestation.envelopeHash);

    // A replayed attestation is refused by the contract.
    await expect(submit(pact.terms.pactId, "recordVerdict", { facilitatorUrl: stack.facilitatorUrl, network: stack.network, attestation, signature })).rejects.toThrow();

    const before = await stack.chain.usdcBalance(seller.address);
    const now = await stack.chain.now();
    const settled = await handleAutoSettle(
      { pactId: pact.terms.pactId, verdict: "allow", allowedAmount: "2" },
      { chainId: stack.chain.chainId, pactContract: stack.chain.addresses.pactContract, facilitator: { facilitatorUrl: stack.facilitatorUrl, network: stack.network, signer: privateKeyToAccount(seller.key) }, now: () => now },
    );
    expect(settled).toMatchObject({ settled: true, amount: "2" });
    expect((await stack.chain.usdcBalance(seller.address)) - before).toBe(2_000_000n);
    expect(await stack.chain.usdcBalance(buyer)).toBe(8_000_000n);
  });

  it("DENY: a delivery that is not the file named is denied on-chain, and release returns the cap to the buyer", async () => {
    served = "something else entirely";
    const { pact, attestation, signature, buyer, verdict } = await buyAndJudge();
    expect(verdict).toBe("DENY");
    expect(attestation.amount).toBe("0");
    await submit(pact.terms.pactId, "recordVerdict", { facilitatorUrl: stack.facilitatorUrl, network: stack.network, attestation, signature });
    expect((await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pact.terms.pactId))!.state).toBe(PactState.Denied);
    expect(await stack.chain.usdcBalance(buyer)).toBe(8_000_000n);
    await submitPactCall({ function: "release", pactId: pact.terms.pactId }, { facilitatorUrl: stack.facilitatorUrl, network: stack.network });
    expect(await stack.chain.usdcBalance(buyer)).toBe(10_000_000n);
    expect((await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pact.terms.pactId))!.state).toBe(PactState.Released);
  });

  it("an attestation signed by any other key is refused by the contract", async () => {
    served = BODY;
    const { pact, attestation } = await buyAndJudge();
    const { verdictTypedData } = await import("@aeacus/core");
    const forged = await privateKeyToAccount(generatePrivateKey()).signTypedData(
      verdictTypedData({ chainId: stack.chain.chainId, pactContract: stack.chain.addresses.pactContract }, attestation),
    );
    await expect(submit(pact.terms.pactId, "recordVerdict", { facilitatorUrl: stack.facilitatorUrl, network: stack.network, attestation, signature: forged })).rejects.toThrow();
    expect((await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pact.terms.pactId))!.state).toBe(PactState.Funded);
  });

  it("the verifier refuses to judge the same escrow twice (409), so no second attestation exists", async () => {
    served = BODY;
    const { pact } = await buyAndJudge();
    const again = await verifierApp.request("/v1/verdicts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ terms: pact.terms, evidence: [{ type: "document", uri: "https://bucket.test/file", sha256: bodySha, mimeType: "text/plain", uploader: pact.terms.buyer, createdAt: new Date().toISOString() }], deliveryReceipt: pact.deliveryReceipt }),
    });
    expect(again.status).toBe(409);
  });
});
