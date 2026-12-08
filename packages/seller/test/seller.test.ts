import { describe, expect, it } from "vitest";
import { generatePrivateKey } from "viem/accounts";
import { AeacusExtraSchema } from "@aeacus/core";
import { Hono } from "hono";
import type { SellerConfigError} from "../src/index.ts";
import { buildPaymentRequired, pactHono, calculateRefundAmount, parseDeliveryHeader, resolveDeadlines, resolveSellerConfig, signDelivery, verifyDelivery } from "../src/index.ts";
import { CHAIN_ID, config, deliveryAddress, escrowRoute, exactRoute, PACT_CONTRACT, seller, sellerKey, USDC, VERIFIER } from "./fixtures.ts";

describe("route guards", () => {
  it("an exact-refund route needs a refund vault", () => {
    expect(() => pactHono(exactRoute, config({ refundVault: undefined }))).toThrow(/REFUND_VAULT_ADDRESS/);
    expect(() => pactHono(escrowRoute, config({ refundVault: undefined }))).not.toThrow();
  });

  it("a payment header that decodes to null or an array answers 402, not 500", async () => {
    const app = new Hono();
    app.use("/r", pactHono(exactRoute, config()));
    app.post("/r", (c) => c.text("served"));
    for (const decoded of ["null", "[]", "42"]) {
      const res = await app.request("http://localhost/r", { method: "POST", headers: { "payment-signature": Buffer.from(decoded).toString("base64") } });
      expect(res.status).toBe(402);
    }
  });
});

describe("resolveSellerConfig", () => {
  it("resolves a complete configuration", () => {
    const cfg = resolveSellerConfig(config());
    expect(cfg).toMatchObject({ network: "elysium", chainId: 99901, caip2: "eip155:99901", sellerAddress: seller, pactContract: PACT_CONTRACT, maxTimeoutSeconds: 120 });
    expect(cfg.delivery.address).toBe(deliveryAddress);
  });

  it("lists every missing value and has no defaults for money or keys", () => {
    try {
      resolveSellerConfig({ network: undefined, sellerAddress: "", deliveryKey: "", verifierAddress: "", usdc: "", pactContract: "", verifierUrl: "", facilitatorUrl: "" });
      expect.unreachable();
    } catch (e) {
      const text = (e as SellerConfigError).problems.join("\n");
      for (const name of ["AEACUS_NETWORK", "SELLER_ADDRESS", "SELLER_DELIVERY_KEY", "VERIFIER_ADDRESS", "USDC_ADDRESS", "PACT_CONTRACT_ADDRESS", "VERIFIER_URL", "FACILITATOR_URL"]) {
        expect(text).toContain(name);
      }
    }
  });

  it("rejects malformed addresses, keys and a delivery key that is the payout key", () => {
    expect(() => resolveSellerConfig(config({ sellerAddress: "GABC" }))).toThrow(/SELLER_ADDRESS is not an EVM address/);
    expect(() => resolveSellerConfig(config({ deliveryKey: "nothex" }))).toThrow(/SELLER_DELIVERY_KEY is not a 32-byte/);
    expect(() => resolveSellerConfig(config({ deliveryKey: sellerKey }))).toThrow(/must not be the payout key/);
    expect(() => resolveSellerConfig(config({ chainId: 1 }))).toThrow(/CHAIN_ID 1 does not match/);
  });
});

describe("buildPaymentRequired", () => {
  const cfg = resolveSellerConfig(config({ refundVault: "0x9999999999999999999999999999999999999999" }));

  it("exact-refund: pact-exact scheme, 6-decimal amount, refund vault named", () => {
    const pr = buildPaymentRequired(exactRoute, {}, cfg, "https://seller.example/r");
    const req = pr.accepts[0]!;
    expect(req).toMatchObject({ scheme: "pact-exact", network: "eip155:99901", asset: USDC, amount: "250000", payTo: seller });
    const extra = AeacusExtraSchema.parse(req.extra.aeacus);
    expect(extra).toMatchObject({ mode: "exact-refund", verifier: VERIFIER, deliveryKey: deliveryAddress, pactContract: PACT_CONTRACT, chainId: CHAIN_ID, refundWindowSeconds: 86_400, refundVault: cfg.refundVault });
    expect(extra.deadlines).toBeUndefined();
  });

  it("escrow: pact scheme with silence and deadlines (default per condition kind)", () => {
    const req = buildPaymentRequired(escrowRoute, {}, cfg, "https://seller.example/r").accepts[0]!;
    expect(req).toMatchObject({ scheme: "pact", amount: "2000000" });
    expect(req.extra.aeacus).toMatchObject({ mode: "escrow", silence: "refund", deadlines: { verdictSeconds: 600, settleSeconds: 3600 } });
    expect(resolveDeadlines(undefined, "unknown.kind")).toEqual({ verdictSeconds: 600, settleSeconds: 3600 });
  });

  it("refuses metering outside escrow and bad prices", () => {
    expect(() => buildPaymentRequired({ ...exactRoute, meter: { unit: "min", unitPrice: "0.01" } }, {}, cfg, "https://s/r")).toThrow(/metering needs escrow/);
    expect(() => buildPaymentRequired({ ...exactRoute, price: "0.0000001" }, {}, cfg, "https://s/r")).toThrow();
  });
});

describe("delivery receipts", () => {
  const d = { chainId: CHAIN_ID, pactContract: PACT_CONTRACT };
  const cfg = resolveSellerConfig(config());
  const pactId = "01".repeat(32);
  const body = Buffer.from('{"translated":"ola mundo"}');

  it("sign and verify over the exact body, for this pact and deployment only", async () => {
    const header = signDelivery(d, pactId, body, cfg.delivery);
    expect(parseDeliveryHeader(header)).toMatchObject({ bodySha256: expect.stringMatching(/^[0-9a-f]{64}$/), signature: expect.stringMatching(/^0x[0-9a-f]{130}$/) });
    expect(await verifyDelivery(d, pactId, body, header, deliveryAddress)).toBe(true);
    expect(await verifyDelivery(d, pactId, Buffer.from("tampered"), header, deliveryAddress)).toBe(false);
    expect(await verifyDelivery(d, "02".repeat(32), body, header, deliveryAddress)).toBe(false);
    expect(await verifyDelivery({ ...d, chainId: 99801 }, pactId, body, header, deliveryAddress)).toBe(false);
    expect(await verifyDelivery(d, pactId, body, header, seller)).toBe(false);
    expect(parseDeliveryHeader("sha256=zz; sig=0x00")).toBeNull();
  });
});

describe("calculateRefundAmount", () => {
  it.each([
    ["2", undefined, "2"],
    ["2", "0.5", "1.5"],
    ["2", "2", "0"],
    ["2", "3", "0"],
    ["0.000003", "0.000001", "0.000002"],
  ])("price %s, allowed %s → %s", (price, allowed, refund) => expect(calculateRefundAmount(price, allowed)).toBe(refund));
});

void generatePrivateKey;
