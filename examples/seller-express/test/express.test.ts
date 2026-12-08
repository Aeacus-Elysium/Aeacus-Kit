/** examples/seller-express on a real local chain: a real agent pays, the facilitator settles on-chain. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearTerminalPacts, DELIVERY_HEADER, verifyDelivery } from "@aeacus/seller";
import { PactState } from "@aeacus/contracts-client";
import { createTestNetwork, type TestNetwork, type TestSeller } from "@aeacus/testing";
import { createApp } from "../src/index.ts";

let net: TestNetwork;
let seller: TestSeller;

beforeAll(async () => {
  net = await createTestNetwork();
  seller = await net.seller();
  await net.mount("https://seller.test", createApp(seller.config, seller.facilitator));
}, 60_000);
afterAll(async () => {
  clearTerminalPacts();
  await net?.close();
});

describe("examples/seller-express", () => {
  it("serves GET /health with its payout address", async () => {
    const res = await net.fetch("https://seller.test/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, seller: seller.address });
  });

  it("answers an unpaid request with 402 and the frozen condition", async () => {
    const res = await net.fetch("https://seller.test/translate?to=es&text=Hello");
    expect(res.status).toBe(402);
    const body = (await res.json()) as { x402Version: number; accepts: { scheme: string; network: string; extra: { aeacus: { condition: { kind: string; lang: string } } } }[] };
    expect(body.x402Version).toBe(2);
    expect(body.accepts[0]!.scheme).toBe("pact-exact");
    expect(body.accepts[0]!.network).toBe(`eip155:${net.chain.chainId}`);
    expect(body.accepts[0]!.extra.aeacus.condition).toEqual({ kind: "document.translation", lang: "es", minPages: 1 });
    expect(res.headers.get(DELIVERY_HEADER)).toBeNull();
  });

  it("is paid on-chain and serves 200 with a delivery receipt signed by its delivery key", async () => {
    const { agent, address } = await net.agent({ balance: "1" });
    const offer = await net.offer("https://seller.test/translate?to=es&text=Hello", { method: "GET" });
    const pact = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "express-1", request: { method: "GET" } });
    expect(JSON.parse(new TextDecoder().decode(pact.body))).toMatchObject({ translated: "Hola mundo", targetLang: "es" });
    const deployment = { chainId: net.chain.chainId, pactContract: net.chain.addresses.pactContract };
    expect(await verifyDelivery(deployment, pact.terms.pactId, pact.body, pact.deliveryReceipt!, seller.deliveryKey)).toBe(true);
    expect((await net.pact(pact.terms.pactId))?.state).toBe(PactState.Paid);
    expect(await net.balance(address)).toBe("0.75");
    expect(await net.balance(seller.address)).toBe("0.25");
  });
});
