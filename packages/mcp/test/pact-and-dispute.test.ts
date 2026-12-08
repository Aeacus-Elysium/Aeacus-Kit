/**
 * K-26: aeacus_buy, aeacus_get_pact and aeacus_dispute through the MCP protocol with a real agent on a
 * real local chain: the real seller middleware, facilitator, contracts and verifier.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { createAeacus, type Aeacus } from "@aeacus/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair } from "@aeacus/adapters";
import { clearTerminalPacts, pactHono, type PactRouteOptions } from "@aeacus/seller";
import { createTestNetwork, VERIFIER_ORIGIN, type TestNetwork, type TestSeller } from "@aeacus/testing";
import { createServer } from "../src/index.ts";

const condition = { kind: "json.schema", schema: { type: "object", required: ["answer"], properties: { answer: { type: "integer" } } } };
const exact: PactRouteOptions<unknown> = { mode: "exact-refund", price: "0.5", asset: "USDC", condition: () => condition, refundWindowSeconds: 3600 };
const escrow: PactRouteOptions<unknown> = { mode: "escrow", price: "2", asset: "USDC", condition: () => condition, refundWindowSeconds: 0, silence: "refund", deadlines: { verdictSeconds: 120, settleSeconds: 600 } };

let net: TestNetwork;
let seller: TestSeller;

beforeAll(async () => {
  net = await createTestNetwork();
  seller = await net.seller();
  for (const [origin, route, body] of [
    ["https://exact.test", exact, { answer: 42 }],
    ["https://escrow.test", escrow, { answer: 42 }],
    ["https://wrong.test", exact, { answer: "forty-two" }],
  ] as const) {
    const app = new Hono();
    app.use("/answer", pactHono(route, seller.config, seller.facilitator));
    app.post("/answer", (c) => c.json(body));
    await net.mount(origin, app);
  }
}, 60_000);
afterAll(async () => {
  await net?.close();
});
afterEach(() => {
  clearTerminalPacts();
});

async function connect(options: { agent?: Aeacus; verifierAddress?: string } = {}) {
  const agent = options.agent ?? (await net.agent({ balance: "10", maxSpend: "5" })).agent;
  const server = createServer({ agent, fetchImpl: net.fetch, verifierAddress: options.verifierAddress ?? net.verifierAddress });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
  await Promise.all([server.connect(b), client.connect(a)]);
  return async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: Boolean(res.isError), value: JSON.parse(res.content[0]!.text) };
  };
}

describe("aeacus_buy", () => {
  it("reads the 402, pays on-chain and returns the delivery and pact id", async () => {
    const call = await connect();
    const { isError, value } = await call("aeacus_buy", { resourceUrl: "https://exact.test/answer", condition, idempotencyKey: "mcp-buy-1", maxPrice: "1" });
    expect(isError).toBe(false);
    expect(value.pactId).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.parse(value.body)).toEqual({ answer: 42 });
    expect(value.paymentTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(value.terms.seller.toLowerCase()).toBe(seller.address.toLowerCase());
  });

  it("refuses before paying: over maxPrice, another payee, another verifier, another condition", async () => {
    const { agent, address } = await net.agent({ balance: "10", maxSpend: "5" });
    const call = await connect({ agent });
    const over = await call("aeacus_buy", { resourceUrl: "https://exact.test/answer", condition, idempotencyKey: "r1", maxPrice: "0.1" });
    expect(over.value.error).toContain("more than maxPrice 0.1");
    const payee = await call("aeacus_buy", { resourceUrl: "https://exact.test/answer", condition, idempotencyKey: "r2", seller: "0x00000000000000000000000000000000000000b2" });
    expect(payee.value.error).toContain("not 0x00000000000000000000000000000000000000b2");
    const cond = await call("aeacus_buy", { resourceUrl: "https://exact.test/answer", condition: { kind: "json.schema", schema: {} }, idempotencyKey: "r3" });
    expect(cond.value.error).toContain("different condition");
    const untrusting = await connect({ agent, verifierAddress: "0x00000000000000000000000000000000000000c3" });
    const verifier = await untrusting("aeacus_buy", { resourceUrl: "https://exact.test/answer", condition, idempotencyKey: "r4" });
    expect(verifier.value.error).toContain("different verifier");
    for (const r of [over, payee, cond, verifier]) expect(r.isError).toBe(true);
    expect(await net.balance(address)).toBe("10");
  });

  it("refuses more than the agent's budget gate allows", async () => {
    const { agent, address } = await net.agent({ balance: "10", maxSpend: "1" });
    const call = await connect({ agent });
    const res = await call("aeacus_buy", { resourceUrl: "https://escrow.test/answer", condition, idempotencyKey: "gate" });
    expect(res.isError).toBe(true);
    expect(res.value.error).toContain("Budget approval rejected by gate");
    expect(await net.balance(address)).toBe("10");
  });
});

describe("aeacus_get_pact", () => {
  it("reports an escrow pact's state, amounts in USDC, deadlines, and when release opens", async () => {
    const call = await connect();
    const bought = await call("aeacus_buy", { resourceUrl: "https://escrow.test/answer", condition, idempotencyKey: "escrow-1", mode: "escrow" });
    expect(bought.isError).toBe(false);
    const { value } = await call("aeacus_get_pact", { pactId: bought.value.pactId });
    expect(value).toMatchObject({ found: true, state: "funded", mode: "escrow", cap: "2", silence: "refund", boughtHere: true, release: { now: false } });
    expect(value.release.why).toContain("waiting for a verdict");

    await net.chain.advance(121);
    const later = await call("aeacus_get_pact", { pactId: bought.value.pactId });
    expect(later.value.release).toEqual({ now: true, why: expect.stringContaining("silence policy is refund") });
  });

  it("reports an exact payment as paid, on-chain", async () => {
    const call = await connect();
    const bought = await call("aeacus_buy", { resourceUrl: "https://exact.test/answer", condition, idempotencyKey: "exact-read" });
    const { value } = await call("aeacus_get_pact", { pactId: bought.value.pactId });
    expect(value).toMatchObject({ found: true, state: "paid", mode: "exact-refund", cap: "0.5", paidToSeller: "0.5", release: { now: false } });
  });

  it("says plainly when the contract has no such pact, and errors when the chain cannot be read", async () => {
    const call = await connect();
    const missing = await call("aeacus_get_pact", { pactId: "0f".repeat(32) });
    expect(missing.value).toMatchObject({ found: false });
    expect(missing.value.state).toBeUndefined();

    const broken = createAeacus({
      network: net.networkConfig,
      wallet: new WalletKeypair(),
      verifierUrl: VERIFIER_ORIGIN,
      chainReader: { getPact: () => Promise.reject(new Error("rpc down")), now: async () => 1 },
      adapters: { discovery: new DiscoveryBazaar({ listings: [] }), reputation: new ReputationIdentity(), gate: new GateManual({}), verifier: new VerifierWitness({ verifierUrl: VERIFIER_ORIGIN }) },
    });
    const down = await (await connect({ agent: broken }))("aeacus_get_pact", { pactId: "0f".repeat(32) });
    expect(down.isError).toBe(true);
    expect(down.value.error).toContain("rpc down");
  });
});

describe("aeacus_dispute", () => {
  it("files dispute-1, then dispute-2, with the terms and receipt this server saw at purchase", async () => {
    const call = await connect();
    const bought = await call("aeacus_buy", { resourceUrl: "https://wrong.test/answer", condition, idempotencyKey: "disputed" });
    expect(bought.isError).toBe(false);
    const evidence = [{ ...net.putEvidence(new TextEncoder().encode(bought.value.body)), mimeType: "application/json" }];
    const first = await call("aeacus_dispute", { pactId: bought.value.pactId, evidence });
    expect(first.isError).toBe(false);
    // The delivery misses its schema: the verifier denies, and signs it.
    expect(first.value).toMatchObject({ filed: true, milestone: "dispute-1", verdict: "DENY", amount: "0" });
    expect(first.value.envelopeRef).toMatch(/^verdict-v1 sha256=/);
    const second = await call("aeacus_dispute", { pactId: bought.value.pactId, evidence });
    expect(second.value.milestone).toBe("dispute-2");
  });

  it("files nothing for a pact it did not buy and has no terms for, for terms of another pact, or without evidence", async () => {
    const call = await connect();
    const evidence = [{ uri: "https://evidence.test/x", sha256: "ab".repeat(32), mimeType: "text/plain" }];
    const unknown = await call("aeacus_dispute", { pactId: "0f".repeat(32), evidence });
    expect(unknown.isError).toBe(true);
    expect(unknown.value.error).toContain("nothing was filed");

    const bought = await call("aeacus_buy", { resourceUrl: "https://exact.test/answer", condition, idempotencyKey: "other-terms" });
    const other = await call("aeacus_dispute", { pactId: "0e".repeat(32), evidence, terms: bought.value.terms });
    expect(other.isError).toBe(true);
    expect(other.value.error).toContain("different pact");

    const none = await call("aeacus_dispute", { pactId: bought.value.pactId, evidence: [] });
    expect(none.isError).toBe(true);
  });
});
