/**
 * The seller middleware and hooks against the real contracts and the real facilitator (local stack): every
 * payment, settle, refund and meter close here is a transaction on an EVM running the Elysium bytecode.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import { Hono } from "hono";
import { secp256k1 } from "@noble/curves/secp256k1";
import { encodeFunctionData, hexToBytes, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { conditionHash, usageTypedData, verdictTypedData } from "@aeacus/core";
import { aeacusRefundVaultAbi, aeacusSellerRegistryAbi, erc20Abi, PactState, readPact } from "@aeacus/contracts-client";
import { submitPactCall } from "@aeacus/contracts-client/submit";
import { startLocalStack, type LocalStack } from "../../testing/src/stack.ts";
import {
  clearRefundedRefs,
  clearTerminalPacts,
  createMeterHook,
  createRefundSigner,
  DELIVERY_HEADER,
  handleAutoSettle,
  handleDisputeRefund,
  handleRefund,
  pact,
  pactHono,
  RemoteKmsSigner,
  resolveKmsSigner,
  runStartupChecks,
  sellerChain,
  verifyDelivery,
  type PactRouteOptions,
  type SellerConfig,
} from "../src/index.ts";

let stack: LocalStack;
let sellerKey: Hex;
let seller: Hex;
let cfg: SellerConfig;
const deliveryKey = generatePrivateKey();

beforeAll(async () => {
  stack = await startLocalStack();
  const s = await stack.chain.newAccount();
  sellerKey = s.key;
  seller = s.account.address;
  cfg = {
    network: "local",
    sellerAddress: seller,
    deliveryKey,
    verifierAddress: stack.chain.verifier,
    verifierUrl: "https://verifier.example",
    usdc: stack.chain.addresses.usdc,
    pactContract: stack.chain.addresses.pactContract,
    refundVault: stack.chain.addresses.refundVault,
    facilitatorUrl: stack.facilitatorUrl,
  };
}, 60_000);
afterAll(async () => stack?.close());
beforeEach(() => {
  clearTerminalPacts();
  clearRefundedRefs();
});

const d = () => ({ chainId: stack.chain.chainId, pactContract: stack.chain.addresses.pactContract });
const escrow: PactRouteOptions<unknown> = { mode: "escrow", price: "2", asset: "USDC", condition: () => ({ kind: "document.translation", lang: "pt" }), refundWindowSeconds: 0 };
const exact: PactRouteOptions<unknown> = { mode: "exact-refund", price: "1.5", asset: "USDC", condition: () => ({ kind: "http.ok" }), refundWindowSeconds: 3600 };

/** 402 → sign → paid request, as an agent does it. */
async function buy(app: { request: (p: string, i?: RequestInit) => Response | Promise<Response> }, path: string, key: Hex, meterKey?: string) {
  const first = await app.request(path);
  expect(first.status).toBe(402);
  const requirement = ((await first.json()) as { accepts: unknown[] }).accepts[0] as never;
  const { header, signed } = await stack.paymentHeader(key, requirement, meterKey ? { meterKey } : {});
  const res = await app.request(path, { headers: { "PAYMENT-SIGNATURE": header } });
  return { res, pactId: signed.pactId, header };
}

async function recordVerdict(pactId: string, verdict: "ALLOW" | "DENY", amount: string) {
  const attestation = { pactId, conditionHash: conditionHash({ kind: "document.translation", lang: "pt" }), envelopeHash: "9".repeat(64), verdict, amount, issuedAt: await stack.chain.now() };
  const signature = await privateKeyToAccount(stack.chain.verifierKey).signTypedData(verdictTypedData(d(), attestation));
  await submitPactCall({ function: "recordVerdict", pactId, attestation, signature }, { facilitatorUrl: stack.facilitatorUrl, network: stack.network });
}

describe("escrow through the paywall", () => {
  it("Hono: funds the pact on-chain, serves, signs delivery, refuses a replay", async () => {
    const buyer = await stack.chain.newAccount("10");
    const app = new Hono();
    app.use("/t", pactHono(escrow, cfg));
    app.get("/t", (c) => c.json({ translated: "olá" }));
    const { res, pactId, header } = await buy(app, "/t", buyer.key);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aeacus-pact")).toBe(pactId);
    const body = new Uint8Array(await res.arrayBuffer());
    expect(await verifyDelivery(d(), pactId, body, res.headers.get(DELIVERY_HEADER)!, privateKeyToAccount(deliveryKey).address)).toBe(true);
    expect(await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pactId)).toMatchObject({ state: PactState.Funded, cap: 2_000_000n });
    expect(await stack.chain.usdcBalance(buyer.account.address)).toBe(8_000_000n);

    const replay = await app.request("/t", { headers: { "PAYMENT-SIGNATURE": header } });
    expect(replay.status).toBe(409);
  });

  it("ALLOW → auto-settle through the facilitator (seller signs, facilitator pays gas)", async () => {
    const buyer = await stack.chain.newAccount("10");
    const app = new Hono();
    app.use("/t", pactHono(escrow, cfg));
    app.get("/t", (c) => c.json({ ok: true }));
    const { pactId } = await buy(app, "/t", buyer.key);
    await recordVerdict(pactId, "ALLOW", "1500000");
    const before = await stack.chain.usdcBalance(seller);
    const out = await handleAutoSettle(
      { pactId, verdict: "allow", allowedAmount: "1.5" },
      { ...d(), facilitator: { facilitatorUrl: stack.facilitatorUrl, network: stack.network, signer: privateKeyToAccount(sellerKey) }, now: () => Math.floor(Date.now() / 1000) + 3600 * 24 },
    );
    expect(out).toMatchObject({ settled: true, amount: "1.5" });
    expect((await stack.chain.usdcBalance(seller)) - before).toBe(1_500_000n);
    expect(await stack.chain.usdcBalance(buyer.account.address)).toBe(8_500_000n);
    expect((await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pactId))!.state).toBe(PactState.Settled);
  });

  it("ALLOW → auto-settle directly from the seller's wallet; more than allowed is refused", async () => {
    const buyer = await stack.chain.newAccount("10");
    const app = new Hono();
    app.use("/t", pactHono(escrow, cfg));
    app.get("/t", (c) => c.json({ ok: true }));
    const { pactId } = await buy(app, "/t", buyer.key);
    await recordVerdict(pactId, "ALLOW", "1000000");
    const chain = sellerChain({ chainId: stack.chain.chainId, rpcUrl: "http://127.0.0.1", account: privateKeyToAccount(sellerKey), transport: stack.chain.transport });
    await expect(handleAutoSettle({ pactId, verdict: "allow", allowedAmount: "1.5" }, { ...d(), chain })).rejects.toThrow(/InvalidAmount/);
    expect(await handleAutoSettle({ pactId, verdict: "allow", allowedAmount: "1" }, { ...d(), chain })).toMatchObject({ settled: true });
    expect(await handleAutoSettle({ pactId, verdict: "deny" }, { ...d(), chain })).toEqual({ settled: false, pactId });
  });

  it("metered: vouchers signed by the buyer's meter key close the meter for units × price", async () => {
    const buyer = await stack.chain.newAccount("10");
    const meterKey = generatePrivateKey();
    const meter = privateKeyToAccount(meterKey);
    const route: PactRouteOptions<unknown> = { ...escrow, condition: () => ({ kind: "meter.minutes" }), meter: { unit: "minute", unitPrice: "0.1" } };
    const app = new Hono();
    app.use("/m", pactHono(route, cfg));
    app.get("/m", (c) => c.json({ session: "open" }));
    const { res, pactId } = await buy(app, "/m", buyer.key, meter.address);
    expect(res.status).toBe(200);
    const onChain = await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pactId);
    expect(onChain!.meterKey).toBe(meter.address);

    const hook = createMeterHook({ deployment: d(), facilitator: { facilitatorUrl: stack.facilitatorUrl, network: stack.network, signer: privateKeyToAccount(sellerKey) }, now: () => Math.floor(Date.now() / 1000) + 3600 * 24 });
    const voucher = async (units: number, key = meterKey) => ({ units, signature: await privateKeyToAccount(key).signTypedData(usageTypedData(d(), { pactId, units })) });
    await hook.onUsageVoucher(pactId, await voucher(3), onChain!.meterKey);
    await hook.onUsageVoucher(pactId, await voucher(7), onChain!.meterKey);
    await expect(hook.onUsageVoucher(pactId, await voucher(5), onChain!.meterKey)).rejects.toThrow(/strictly increase/);
    await expect(hook.onUsageVoucher(pactId, await voucher(9, buyer.key), onChain!.meterKey)).rejects.toThrow(/invalid usage voucher/);
    const before = await stack.chain.usdcBalance(seller);
    expect(await hook.closeMeter(pactId)).toMatchObject({ closed: true, units: 7 });
    expect((await stack.chain.usdcBalance(seller)) - before).toBe(700_000n);
    expect(await stack.chain.usdcBalance(buyer.account.address)).toBe(9_300_000n);
  });
});

describe("exact-refund through the paywall", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const app = express();
    app.get("/x", pact(exact, cfg), (_req, res) => {
      res.json({ ok: 1 });
    });
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  const viaExpress = { request: (p: string, init?: RequestInit) => fetch(`${base}${p}`, init) };

  it("Express: pays the seller through the pact contract, which records the payment", async () => {
    const buyer = await stack.chain.newAccount("5");
    const before = await stack.chain.usdcBalance(seller);
    const { res, pactId } = await buy(viaExpress, "/x", buyer.key);
    expect(res.status).toBe(200);
    expect(res.headers.get(DELIVERY_HEADER)).toBeTruthy();
    expect((await stack.chain.usdcBalance(seller)) - before).toBe(1_500_000n);
    expect(await readPact(stack.chain.publicClient, stack.chain.addresses.pactContract, pactId)).toMatchObject({ state: PactState.Paid, paidToSeller: 1_500_000n });
  });

  it("refunds from the vault float with a refund-only key, once, to the buyer on record", async () => {
    const buyer = await stack.chain.newAccount("5");
    const { pactId } = await buy(viaExpress, "/x", buyer.key);

    // The seller funds its float and names a refund-only key.
    const sellerWallet = stack.chain.walletFor(privateKeyToAccount(sellerKey));
    const wait = (hash: Hex) => stack.chain.publicClient.waitForTransactionReceipt({ hash });
    await stack.chain.mintUsdc(seller, "10");
    await wait(await sellerWallet.writeContract({ address: stack.chain.addresses.usdc, abi: erc20Abi, functionName: "approve", args: [stack.chain.addresses.refundVault, 10_000_000n] }));
    await wait(await sellerWallet.writeContract({ address: stack.chain.addresses.refundVault, abi: aeacusRefundVaultAbi, functionName: "deposit", args: [seller, 10_000_000n] }));
    const refunderKey = (await stack.chain.newAccount()).key;
    const refunder = createRefundSigner(refunderKey, stack.chain.addresses.refundVault);
    await wait(await sellerWallet.writeContract({ address: stack.chain.addresses.refundVault, abi: aeacusRefundVaultAbi, functionName: "setRefundPolicy", args: [refunder.address, 3600n] }));

    const chain = sellerChain({ chainId: stack.chain.chainId, rpcUrl: "http://127.0.0.1", account: refunder.account, transport: stack.chain.transport });
    const options = { refundVault: stack.chain.addresses.refundVault, merchant: seller, chain };
    const balance = await stack.chain.usdcBalance(buyer.account.address);
    const out = await handleDisputeRefund({ pactId, price: "1.5", verdict: "allow", allowedAmount: "1", envelopeHash: "4".repeat(64) }, options);
    expect(out).toMatchObject({ refunded: true, refundAmount: "0.5", receiptLeaf: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect((await stack.chain.usdcBalance(buyer.account.address)) - balance).toBe(500_000n);

    // Once per pact in this process, and the vault never pays more than was paid in total.
    expect(await handleRefund({ pactId, price: "1.5", verdict: "deny" }, options)).toMatchObject({ refunded: false, error: "AlreadyRefunded" });
    clearRefundedRefs();
    expect((await handleRefund({ pactId, price: "1.5", verdict: "deny" }, options)).error).toMatch(/ExceedsPayment/);

    // The refund-only key signs nothing but vault refunds.
    const tx = (to: Hex, data: Hex) => refunder.account.signTransaction!({ to, data, chainId: stack.chain.chainId, gas: 100_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, nonce: 0, type: "eip1559" });
    await expect(tx(stack.chain.addresses.usdc, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [refunder.address, 1n] }))).rejects.toThrow(/only go to the refund vault/);
    await expect(tx(stack.chain.addresses.refundVault, encodeFunctionData({ abi: aeacusRefundVaultAbi, functionName: "withdraw", args: [1n, refunder.address] }))).rejects.toThrow(/is not 'refund'/);
    await expect(tx(stack.chain.addresses.refundVault, encodeFunctionData({ abi: aeacusRefundVaultAbi, functionName: "refund", args: [seller, `0x${pactId}`, 1n] }))).resolves.toMatch(/^0x/);
    await expect(refunder.account.signMessage!({ message: "hi" })).rejects.toThrow(/not allowed/);
  });
});

describe("startup checks", () => {
  it("pass against a correct deployment and catch a wrong verifier, token or vault", async () => {
    const opts = { transport: stack.chain.transport };
    // A float of its own, so this test does not lean on the refund test having run first.
    const sellerWallet = stack.chain.walletFor(privateKeyToAccount(sellerKey));
    const wait = (hash: Hex) => stack.chain.publicClient.waitForTransactionReceipt({ hash });
    await stack.chain.mintUsdc(seller, "1");
    await wait(await sellerWallet.writeContract({ address: stack.chain.addresses.usdc, abi: erc20Abi, functionName: "approve", args: [stack.chain.addresses.refundVault, 1_000_000n] }));
    await wait(await sellerWallet.writeContract({ address: stack.chain.addresses.refundVault, abi: aeacusRefundVaultAbi, functionName: "deposit", args: [seller, 1_000_000n] }));
    await expect(runStartupChecks({ ...opts, config: cfg })).resolves.toBeUndefined();
    await expect(runStartupChecks({ ...opts, config: { ...cfg, verifierAddress: seller } })).rejects.toThrow(/trusts verifier/);
    await expect(runStartupChecks({ ...opts, config: { ...cfg, usdc: seller } })).rejects.toThrow(/pays in/);
    await expect(runStartupChecks({ ...opts, config: { ...cfg, refundVault: stack.chain.addresses.receiptAnchor } })).rejects.toThrow(/not a refund vault/);
    await expect(runStartupChecks({ ...opts, config: { ...cfg, network: "elysium" } })).rejects.toThrow(/serves chain 31337/);
    await expect(runStartupChecks({ ...opts, config: { ...cfg, pactContract: seller } })).rejects.toThrow(/no contract/);
  });

  it("refuse a seller with no refund float, or whose registered delivery key is not its own", async () => {
    const opts = { transport: stack.chain.transport };
    const fresh = await stack.chain.newAccount();
    const freshCfg = { ...cfg, sellerAddress: fresh.account.address };
    await expect(runStartupChecks({ ...opts, config: freshCfg })).rejects.toThrow(/no refund float/);

    const noVault = { ...freshCfg, refundVault: undefined };
    const registry = stack.chain.addresses.sellerRegistry;
    await expect(runStartupChecks({ ...opts, config: noVault, sellerRegistry: registry })).rejects.toThrow(/would reject every receipt/);
    const wallet = stack.chain.walletFor(fresh.account);
    const hash = await wallet.writeContract({ address: registry, abi: aeacusSellerRegistryAbi, functionName: "setDeliveryKey", args: [privateKeyToAccount(deliveryKey).address] });
    await stack.chain.publicClient.waitForTransactionReceipt({ hash });
    await expect(runStartupChecks({ ...opts, config: noVault, sellerRegistry: registry })).resolves.toBeUndefined();
  });

  it("refuse exact-refund routes without a vault, or with a vault window shorter than the routes promise", async () => {
    const opts = { transport: stack.chain.transport };
    await expect(runStartupChecks({ ...opts, config: { ...cfg, refundVault: undefined }, exactRefundWindowSeconds: 3600 })).rejects.toThrow(/need REFUND_VAULT_ADDRESS/);
    await expect(runStartupChecks({ ...opts, config: cfg, exactRefundWindowSeconds: 10_000_000 })).rejects.toThrow(/call setRefundPolicy/);
  });
});

describe("KMS signers", () => {
  const kmsKey = generatePrivateKey();
  const kmsAddress = privateKeyToAccount(kmsKey).address;
  /** A KMS that returns DER, as AWS and GCP do. */
  const derKms = async (digest: Hex) => secp256k1.sign(hexToBytes(digest), hexToBytes(kmsKey)).toDERRawBytes();

  it("a remote secp256k1 KMS signs transactions that land on-chain", async () => {
    const signer = new RemoteKmsSigner(kmsAddress, derKms);
    await stack.chain.setGas(kmsAddress);
    const wallet = stack.chain.walletFor(await signer.toAccount());
    const hash = await wallet.writeContract({ address: stack.chain.addresses.sellerRegistry, abi: aeacusSellerRegistryAbi, functionName: "setChallengeUrl", args: ["https://kms.example/challenge"] });
    expect((await stack.chain.publicClient.waitForTransactionReceipt({ hash })).status).toBe("success");
    const typed = usageTypedData(d(), { pactId: "aa".repeat(32), units: 1 });
    const { isTypedSignatureBy } = await import("@aeacus/core");
    expect(await isTypedSignatureBy(typed, await (await signer.toAccount()).signTypedData!(typed), kmsAddress)).toBe(true);
  });

  it("refuses a KMS that answers for another key", async () => {
    const other = generatePrivateKey();
    const signer = new RemoteKmsSigner(kmsAddress, async (digest) => secp256k1.sign(hexToBytes(digest), hexToBytes(other)).toDERRawBytes());
    await expect(signer.signDigest(`0x${"11".repeat(32)}`)).rejects.toThrow(/does not recover/);
  });

  it("speaks the HTTP signer protocol", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url} ${new Headers(init?.headers).get("authorization")}`);
      if (url.endsWith("/keys/k1")) return new Response(JSON.stringify({ address: kmsAddress }));
      const { digest } = JSON.parse(String(init!.body)) as { digest: Hex };
      return new Response(JSON.stringify({ signature: Buffer.from(await derKms(digest)).toString("base64") }));
    }) as unknown as typeof fetch;
    const signer = resolveKmsSigner({ kmsEndpoint: "https://kms.example/", kmsKeyId: "k1", kmsToken: "t", fetchImpl });
    expect(await signer.getAddress()).toBe(kmsAddress);
    expect(await signer.signDigest(`0x${"22".repeat(32)}`)).toMatch(/^0x[0-9a-f]{130}$/);
    expect(calls).toEqual(["GET https://kms.example/keys/k1 Bearer t", "POST https://kms.example/sign Bearer t"]);
  });

  it("never falls back to a local key when a KMS is configured, and refuses Vault Transit", () => {
    expect(() => resolveKmsSigner({ kmsKeyId: "arn:aws:kms:k", localKey: generatePrivateKey() })).toThrow(/Refusing/);
    expect(() => resolveKmsSigner({ kmsKeyId: "vault:seller" })).toThrow(/Vault Transit has no secp256k1/);
    expect(() => resolveKmsSigner({ remoteSignFn: derKms })).toThrow(/remoteAddress/);
    expect(resolveKmsSigner({ localKey: kmsKey }).isRemote()).toBe(false);
  });
});

