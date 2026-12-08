/**
 * ADR-019 against the real contracts: the verifier checks a verdict request's terms against the pact
 * contract and the seller registry on a devchain, and refuses anything the chain does not back.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { conditionHash, fromUnits, pactId as derivePactId, type PactTerms } from "@aeacus/core";
import { aeacusSellerRegistryAbi } from "@aeacus/contracts-client";
import { clearTerminalPacts, pactHono, type PactRouteOptions, type SellerConfig } from "@aeacus/seller";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startLocalStack, type LocalStack } from "../../../packages/testing/src/stack.ts";
import { checkTermsAgainstChain, rpcChainReader, type ChainReader } from "../src/chain-terms.ts";
import { createApp, disputeWindowFor } from "../src/server.ts";
import { MemoryVerdictStore } from "../src/store.ts";
import { newSigner } from "./fixtures.ts";

let stack: LocalStack;
let reader: ChainReader;
let verifier: string;
let seller: { key: `0x${string}`; address: `0x${string}` };
const deliveryKey = generatePrivateKey();
const deliveryAddress = privateKeyToAccount(deliveryKey).address;
let app: Hono;

const escrowCondition = { kind: "document.translation", lang: "pt", minPages: 1 };
const exactCondition = { kind: "http.ok" };
const escrow: PactRouteOptions<unknown> = { mode: "escrow", price: "2", asset: "USDC", condition: () => escrowCondition, refundWindowSeconds: 0 };
const exact: PactRouteOptions<unknown> = { mode: "exact-refund", price: "1", asset: "USDC", condition: () => exactCondition, refundWindowSeconds: 3600 };

/** Buys through the real paywall and returns the terms an agent would send the verifier. */
async function purchase(path: "/escrow" | "/exact"): Promise<PactTerms> {
  const buyer = await stack.chain.newAccount("10");
  const first = await app.request(path);
  const requirement = ((await first.json()) as { accepts: unknown[] }).accepts[0] as never;
  const { header, signed } = await stack.paymentHeader(buyer.key, requirement);
  const res = await app.request(path, { headers: { "PAYMENT-SIGNATURE": header } });
  expect(res.status).toBe(200);
  const t = signed.terms;
  const p = signed.params as { nonce: bigint };
  return {
    pactId: signed.pactId,
    mode: t.mode,
    chainId: t.chainId,
    pactContract: t.pactContract,
    buyer: buyer.account.address,
    seller: seller.address,
    resourceUrl: "https://seller.test" + path,
    cap: fromUnits(BigInt((requirement as { amount: string }).amount)),
    nonce: p.nonce.toString(),
    conditionHash: conditionHash(t.condition),
    condition: t.condition,
    verifier: t.verifier,
    deliveryKey: t.deliveryKey,
    metered: false,
    refundWindowSeconds: t.refundWindowSeconds,
  };
}

beforeAll(async () => {
  stack = await startLocalStack();
  verifier = stack.chain.verifier;
  const s = await stack.chain.newAccount();
  seller = { key: s.key, address: s.account.address };
  const cfg: SellerConfig = {
    network: "local",
    sellerAddress: seller.address,
    deliveryKey,
    verifierAddress: verifier,
    verifierUrl: "https://verifier.test",
    usdc: stack.chain.addresses.usdc,
    pactContract: stack.chain.addresses.pactContract,
    refundVault: stack.chain.addresses.refundVault,
    facilitatorUrl: stack.facilitatorUrl,
  };
  app = new Hono();
  app.use("/escrow", pactHono(escrow, cfg));
  app.get("/escrow", (c) => c.text("traduzido"));
  app.use("/exact", pactHono(exact, cfg));
  app.get("/exact", (c) => c.text("ok"));
  reader = rpcChainReader({
    chainId: stack.chain.chainId,
    rpcUrl: "http://127.0.0.1",
    pactContract: stack.chain.addresses.pactContract,
    sellerRegistry: stack.chain.addresses.sellerRegistry,
    refundVault: stack.chain.addresses.refundVault,
    publicClient: stack.chain.publicClient,
  });
  // The seller publishes its hot delivery key in the registry, from its own address.
  const wallet = stack.chain.walletFor(s.account);
  const hash = await wallet.writeContract({ address: stack.chain.addresses.sellerRegistry, abi: aeacusSellerRegistryAbi, functionName: "setDeliveryKey", args: [deliveryAddress] });
  await stack.chain.publicClient.waitForTransactionReceipt({ hash });
}, 60_000);
afterAll(async () => stack?.close());

const check = (terms: PactTerms, milestone = "delivery", v = verifier) => {
  clearTerminalPacts();
  return checkTermsAgainstChain(terms, milestone, reader, v);
};

describe("checkTermsAgainstChain (ADR-019)", () => {
  it("accepts an escrow pact's own terms with the delivery key the seller published", async () => {
    expect(await check(await purchase("/escrow"))).toEqual([]);
  });

  it("accepts an exact payment's own terms (recorded on-chain as paid)", async () => {
    expect(await check(await purchase("/exact"))).toEqual([]);
  });

  it("accepts the seller address itself as the delivery key", async () => {
    const terms = await purchase("/escrow");
    expect(await check({ ...terms, deliveryKey: seller.address })).toEqual([]);
  });

  it("refuses an easier condition sent under the pact's real condition hash", async () => {
    const terms = await purchase("/escrow");
    expect(await check({ ...terms, condition: { kind: "http.ok" } })).toContain("conditionHash is not the hash of condition");
  });

  it("refuses an easier condition sent with its own hash under the real pact id", async () => {
    const terms = await purchase("/escrow");
    const easy = { kind: "http.ok" };
    const problems = await check({ ...terms, condition: easy, conditionHash: conditionHash(easy) });
    expect(problems).toContain("pactId is not derived from the chain, contract, buyer, seller, nonce and the condition");
    expect(problems).toContain("condition does not match the pact's conditionHash on-chain");
  });

  it("refuses a delivery key the seller never published (a buyer signing its own receipt)", async () => {
    const terms = await purchase("/escrow");
    expect(await check({ ...terms, deliveryKey: terms.buyer })).toContain(
      "deliveryKey is neither the seller address nor the delivery key it published in the seller registry",
    );
  });

  it("refuses terms without a delivery key, so no receipt check can fall back to DENY", async () => {
    const { deliveryKey: _d, ...terms } = await purchase("/escrow");
    expect(await check(terms as PactTerms)).toContain("deliveryKey is required");
  });

  it("refuses a cap, buyer or seller that differs from the chain", async () => {
    const terms = await purchase("/escrow");
    expect(await check({ ...terms, cap: "1.5" })).toContain("cap does not match the pact on-chain");
    const other = privateKeyToAccount(generatePrivateKey()).address;
    expect(await check({ ...terms, buyer: other })).toContain("buyer does not match the pact on-chain");
    expect(await check({ ...terms, seller: other })).toContain("seller does not match the pact on-chain");
  });

  it("refuses a mode that differs from the chain", async () => {
    const e = await purchase("/escrow");
    const x = await purchase("/exact");
    expect(await check({ ...e, mode: "exact-refund" })).toContain("the pact on-chain is not an exact payment");
    expect(await check({ ...x, mode: "escrow" })).toContain("the pact on-chain is an exact payment, not an escrow");
  });

  it("refuses a pact the contract doesn't have, and an escrow that already has its verdict", async () => {
    const terms = await purchase("/escrow");
    const nonce = "999";
    const ghost = { ...terms, nonce, pactId: derivePactId({ chainId: terms.chainId, pactContract: terms.pactContract, buyer: terms.buyer, seller: terms.seller, nonce: 999n, conditionHash: terms.conditionHash }) };
    expect(await check(ghost)).toContain("no pact with this pactId on the configured pact contract");

    await stack.chain.advance(7200); // past the settle deadline
    const { submitPactCall } = await import("@aeacus/contracts-client/submit");
    await submitPactCall({ function: "release", pactId: terms.pactId }, { facilitatorUrl: stack.facilitatorUrl, network: stack.network });
    expect(await check(terms)).toContain("the pact is no longer waiting for a verdict");
    expect(await check(terms, "dispute-1")).toEqual([]);
  });

  it("refuses terms for another verifier, chain or pact contract (ADR-027)", async () => {
    const terms = await purchase("/escrow");
    const stranger = newSigner().address;
    expect(await check(terms, "delivery", stranger)).toEqual(expect.arrayContaining(["the terms name another verifier", "the pact on-chain names another verifier"]));
    expect(await check({ ...terms, chainId: 99901 })).toContain(`chainId 99901 is not this verifier's chain (${stack.chain.chainId})`);
    const elsewhere = "0x1111111111111111111111111111111111111111";
    const problems = await check({ ...terms, pactContract: elsewhere });
    expect(problems).toContain("pactContract is not the pact contract this verifier serves");
  });

  it("reads the seller's challenge URL and refund window from the chain", async () => {
    expect(await reader.sellerChallengeUrl!(seller.address)).toBeNull();
    const wallet = stack.chain.walletFor(privateKeyToAccount(seller.key));
    const hash = await wallet.writeContract({ address: stack.chain.addresses.sellerRegistry, abi: aeacusSellerRegistryAbi, functionName: "setChallengeUrl", args: ["https://seller.example/aeacus/challenge"] });
    await stack.chain.publicClient.waitForTransactionReceipt({ hash });
    expect(await reader.sellerChallengeUrl!(seller.address)).toBe("https://seller.example/aeacus/challenge");
    expect(await reader.sellerRefundWindow!(seller.address)).toBe(0);
  });

  it("bounds a dispute by the shorter of the terms' window and the seller's vault window", async () => {
    const terms = await purchase("/exact");
    const pact = await reader.getPact(terms.pactId);
    expect(await disputeWindowFor(reader, terms)).toEqual({ openedAt: pact!.openedAt, refundWindowSeconds: 0 });
    expect(await disputeWindowFor({ ...reader, sellerRefundWindow: async () => null }, { ...terms, refundWindowSeconds: 10 ** 9 })).toMatchObject({ refundWindowSeconds: 10 ** 9 });
  });
});

describe("POST /v1/verdicts checks terms before anything is judged or signed", () => {
  const evidence = [{ type: "document", uri: "https://e.test/a", sha256: "a".repeat(64), mimeType: "text/plain", uploader: "0x1111111111111111111111111111111111111111", createdAt: "2026-11-08T00:00:00.000Z" }];
  const post = async (a: ReturnType<typeof createApp>) =>
    a.request("/v1/verdicts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ terms: await purchase("/exact"), evidence }) });

  it("answers 422 with the reasons and never runs the pipeline", async () => {
    let ran = false;
    const a = createApp({
      signer: newSigner(),
      store: new MemoryVerdictStore(),
      checkTerms: async () => ["cap does not match the pact on-chain"],
      pipeline: async () => {
        ran = true;
        throw new Error("must not run");
      },
    });
    const res = await post(a);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "terms_mismatch", problems: ["cap does not match the pact on-chain"] });
    expect(ran).toBe(false);
  });

  it("answers 503 and signs nothing when the chain can't be read", async () => {
    let ran = false;
    const a = createApp({
      signer: newSigner(),
      store: new MemoryVerdictStore(),
      checkTerms: async () => {
        throw new Error("rpc unreachable");
      },
      pipeline: async () => {
        ran = true;
        throw new Error("must not run");
      },
    });
    const res = await post(a);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "chain_unavailable" });
    expect(ran).toBe(false);
  });
});
