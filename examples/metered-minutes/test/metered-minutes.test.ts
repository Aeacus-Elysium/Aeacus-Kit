/** examples/metered-minutes (P7-04): a whole pay-per-minute session on a local chain with the real contracts. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMeterKey } from "@aeacus/agent";
import { usageTypedData } from "@aeacus/core";
import { PactState } from "@aeacus/contracts-client";
import { clearTerminalPacts } from "@aeacus/seller";
import { createTestNetwork, type TestNetwork, type TestSeller } from "@aeacus/testing";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { runMeteredDemo } from "../src/index.ts";
import { createMeteredServer } from "../src/server.ts";
import { startMeteredClient } from "../src/client.ts";

describe("runMeteredDemo", () => {
  it("pays the seller for the minutes used and returns the rest of the cap", async () => {
    const r = await runMeteredDemo({ minutes: 3, unitPrice: "0.05", cap: "0.25", log: () => {} });
    expect(r).toMatchObject({ minutes: 3, sellerReceived: "0.15", buyerBalance: "0.85" });
  }, 60_000);
});

describe("the metered server", () => {
  let net: TestNetwork;
  let seller: TestSeller;
  const ORIGIN = "https://m.test";
  beforeAll(async () => {
    net = await createTestNetwork();
    seller = await net.seller();
    const now = await net.chain.now();
    const server = createMeteredServer({ config: seller.config, facilitator: seller.facilitator, sellerKey: seller.key, publicClient: net.chain.publicClient, unitPrice: "0.1", cap: "0.4", now: () => now });
    await net.mount(ORIGIN, server.app);
  }, 60_000);
  afterAll(async () => {
    clearTerminalPacts();
    await net?.close();
  });

  async function open() {
    const { agent } = await net.agent({ balance: "1" });
    const meter = createMeterKey();
    const offer = await net.offer(`${ORIGIN}/session`);
    const pact = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: `s_${Math.random()}`, meterKey: meter.address });
    const deployment = { chainId: net.chain.chainId, pactContract: net.chain.addresses.pactContract };
    return { pactId: pact.terms.pactId, meter, deployment };
  }
  const post = (path: string, body: unknown) => net.fetch(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("locks the cap on-chain, refuses vouchers beyond it, and closes for what was used", async () => {
    const { pactId, meter, deployment } = await open();
    expect((await net.pact(pactId))?.state).toBe(PactState.Funded);
    const client = startMeteredClient({ pactId, meterKey: meter.privateKey, deployment, unitPrice: "0.1", cap: "0.4", voucherUrl: `${ORIGIN}/meter/voucher`, fetchImpl: net.fetch });
    await client.loop.tick(1);
    await client.loop.tick(2);
    await expect(client.loop.tick(2)).rejects.toThrow(/Meter cap exceeded/);
    expect(client.sent.map((s) => s.voucher.units)).toEqual([1, 3]);
    client.loop.stop();
    expect(client.loop.isActive()).toBe(false);
    const res = await post("/meter/stop", { pactId });
    expect(await res.json()).toMatchObject({ closed: true, units: 3 });
    expect((await net.pact(pactId))?.paidToSeller).toBe(300_000n);
  });

  it("refuses a voucher not signed by the pact's meter key, a replayed one, and one for an unknown pact", async () => {
    const { pactId, meter, deployment } = await open();
    const sign = (key: `0x${string}`, units: number) => privateKeyToAccount(key).signTypedData(usageTypedData(deployment, { pactId, units }));
    const forged = await post("/meter/voucher", { pactId, units: 2, signature: await sign(generatePrivateKey(), 2) });
    expect(forged.status).toBe(400);
    expect(((await forged.json()) as { error: string }).error).toContain("invalid usage voucher");
    expect((await post("/meter/voucher", { pactId, units: 2, signature: await sign(meter.privateKey, 2) })).status).toBe(200);
    const replay = await post("/meter/voucher", { pactId, units: 2, signature: await sign(meter.privateKey, 2) });
    expect(((await replay.json()) as { error: string }).error).toContain("strictly increase");
    const unknown = await post("/meter/voucher", { pactId: "0f".repeat(32), units: 1, signature: "0x" });
    expect(((await unknown.json()) as { error: string }).error).toContain("no pact");
  });
});
