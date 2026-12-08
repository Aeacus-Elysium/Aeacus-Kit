/**
 * K-24: the demo seller on a real local chain. Pinned: its 402 offers exactly the frozen terms, a real
 * agent pays it on-chain, what it delivers passes the verifier's own model-free rule for that condition,
 * it answers challenges about what it served, and a half-configured deploy says what is missing instead
 * of serving.
 */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { aeacusTermsOf, conditionHash, toUnits } from "@aeacus/core";
import { PactState } from "@aeacus/contracts-client";
import { clearTerminalPacts, MemoryDeliveryLedger, parseDeliveryHeader, verifyDelivery } from "@aeacus/seller";
import { createTestNetwork, type TestNetwork, type TestSeller } from "@aeacus/testing";
import { jsonSchema } from "../../verifier/src/rules/model-free.ts";
import { CHALLENGE_PATH, createDemoSeller, DEMO_CONDITION, DEMO_PATH } from "../src/app.ts";

let net: TestNetwork;
let seller: TestSeller;

beforeAll(async () => {
  net = await createTestNetwork();
  seller = await net.seller();
}, 60_000);
afterAll(async () => {
  await net?.close();
});

describe("demo seller", () => {
  it("offers 0.01 USDC, exact-refund, to its own address, for the frozen condition, on the configured chain", async () => {
    const app = createDemoSeller({ config: seller.config, facilitator: seller.facilitator });
    const res = await app.request(DEMO_PATH, { method: "POST", headers: { "X-Aeacus-Nonce": "1" } });
    expect(res.status).toBe(402);
    await net.mount("https://demo.test", app);
    const offer = await net.offer(`https://demo.test${DEMO_PATH}`);
    expect(offer.requirement).toMatchObject({ amount: String(toUnits("0.01")), payTo: seller.address, network: `eip155:${net.chain.chainId}` });
    const terms = aeacusTermsOf(offer.requirement);
    expect(terms.mode).toBe("exact-refund");
    expect(terms.pactContract.toLowerCase()).toBe(net.chain.addresses.pactContract.toLowerCase());
    expect(conditionHash(terms.condition)).toBe(conditionHash({ ...DEMO_CONDITION }));
  });

  it("is paid on-chain and delivers a fortune the verifier's json.schema rule would pay for, with a receipt over it", async () => {
    clearTerminalPacts();
    const ledger = new MemoryDeliveryLedger();
    const app = createDemoSeller({ config: seller.config, facilitator: seller.facilitator, ledger, pick: () => 2, now: () => new Date("2026-12-03T10:00:00.000Z") });
    await net.mount("https://paid.test", app);
    const { agent, address } = await net.agent({ balance: "1" });
    const offer = await net.offer(`https://paid.test${DEMO_PATH}`);
    const pact = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "demo-seller-1" });

    expect(JSON.parse(new TextDecoder().decode(pact.body))).toEqual({ fortune: "Your next purchase will arrive exactly as described.", servedAt: "2026-12-03T10:00:00.000Z" });
    expect(await net.balance(address)).toBe("0.99");
    expect((await net.pact(pact.terms.pactId))?.state).toBe(PactState.Paid);

    const receipt = parseDeliveryHeader(pact.deliveryReceipt!)!;
    const sha = createHash("sha256").update(pact.body).digest("hex");
    expect(receipt.bodySha256).toBe(sha);
    const deployment = { chainId: net.chain.chainId, pactContract: net.chain.addresses.pactContract };
    expect(await verifyDelivery(deployment, pact.terms.pactId, pact.body, pact.deliveryReceipt!, seller.deliveryKey)).toBe(true);
    const decision = jsonSchema.decide({ bodySha256: sha, bytes: pact.body }, { ...DEMO_CONDITION }, toUnits("0.01"));
    expect(decision).toMatchObject({ verdict: "ALLOW", amount: toUnits("0.01") });

    const challenged = await app.request(CHALLENGE_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "non_delivery_challenge", pactId: pact.terms.pactId }),
    });
    expect(await challenged.json()).toEqual({ pactId: pact.terms.pactId, deliveryReceipt: pact.deliveryReceipt });
  });

  it("answers a facilitator refusal with a stated 502 and charges nothing", async () => {
    clearTerminalPacts();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await net.mount("https://refusing.test", createDemoSeller({ config: seller.config, facilitator: seller.facilitator }));
    const { agent, address } = await net.agent({ balance: "1" });
    const offer = await net.offer(`https://refusing.test${DEMO_PATH}`);
    net.failNext({ kind: "unauthorized" });
    await expect(agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "demo-seller-refused" })).rejects.toThrow(/missing_auth_header|502/);
    expect(await net.balance(address)).toBe("1");
  });

  it("uses the forwarded https origin behind a proxy", async () => {
    const res = await createDemoSeller({ config: seller.config, facilitator: seller.facilitator }).request("http://demo.test/", { headers: { "x-forwarded-proto": "https" } });
    expect(((await res.json()) as { try: string }).try).toBe("aeacus demo --seller https://demo.test/fortune");
  });

  it("describes itself at /, with its chain, pact contract, delivery key and the command to try it", async () => {
    const res = await createDemoSeller({ config: seller.config, facilitator: seller.facilitator }).request("https://demo.test/");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      configured: true,
      seller: seller.address,
      chainId: net.chain.chainId,
      pactContract: net.chain.addresses.pactContract,
      deliveryKey: seller.deliveryKey,
      try: "aeacus demo --seller https://demo.test/fortune",
    });
  });

  it("answers 503 with what is missing when it is not configured, and never serves", async () => {
    const saved = { ...process.env };
    for (const k of ["AEACUS_NETWORK", "SELLER_ADDRESS", "SELLER_DELIVERY_KEY", "VERIFIER_ADDRESS", "VERIFIER_URL", "USDC_ADDRESS", "PACT_CONTRACT_ADDRESS", "FACILITATOR_URL"]) delete process.env[k];
    try {
      const app = createDemoSeller();
      const health = await app.request("/health");
      expect(health.status).toBe(503);
      const problems = ((await health.json()) as { problems: string[] }).problems;
      expect(problems).toContain("SELLER_ADDRESS is not set");
      expect(problems).toContain("PACT_CONTRACT_ADDRESS is not set");
      expect((await app.request(DEMO_PATH, { method: "POST" })).status).toBe(503);
      expect(((await (await app.request("/")).json()) as { configured: boolean }).configured).toBe(false);
    } finally {
      process.env = saved;
    }
  });
});
