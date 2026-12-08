/**
 * ADR-025: the seller's challenge endpoint. Pinned: the middleware records what it is sure of (a receipt
 * it signed, a paid request it failed), the endpoint never says "not delivered" about a pact it does not
 * know, and the verifier's own client reads each answer the way the seller meant it.
 */
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { Hono } from "hono";
import { pact, clearTerminalPacts } from "../src/express.ts";
import { pactHono } from "../src/hono.ts";
import { DELIVERY_HEADER, parseDeliveryHeader, verifyDelivery } from "../src/delivery.ts";
import { answerChallenge, challengeHandler, challengeHandlerHono, MemoryDeliveryLedger, recordDelivery, type DeliveryLedger } from "../src/challenge.ts";
import { CHAIN_ID, config, deliveryAddress, exactRoute as routeOptions, fakeFacilitator as facilitator, PACT_CONTRACT, paymentFor } from "./fixtures.ts";
// The verifier's own client, so the round trip below is the real protocol on both ends.
import { challengeNonDelivery } from "../../../services/verifier/src/non-delivery.ts";

const challenge = (pactId: string) => ({ type: "non_delivery_challenge", pactId, timestamp: new Date().toISOString() });

const configWith = (ledger: DeliveryLedger) => config({}, ledger);

describe("the ledger", () => {
  it("keeps a delivery even if a later failure for the same pact is reported", async () => {
    const ledger = new MemoryDeliveryLedger();
    await recordDelivery(ledger, "AA".repeat(32), 200, "sha256=x; sig=y");
    await recordDelivery(ledger, "aa".repeat(32), 500, null);
    expect(ledger.lookup("aa".repeat(32))).toMatchObject({ kind: "delivered", receipt: "sha256=x; sig=y" });
  });

  it("never throws into the response path when a write fails", async () => {
    const broken: DeliveryLedger = { record: () => Promise.reject(new Error("disk full")), lookup: () => null };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(recordDelivery(broken, "aa".repeat(32), 200, "r")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("answerChallenge", () => {
  const ledger = new MemoryDeliveryLedger();
  ledger.record("aa".repeat(32), { kind: "delivered", receipt: "sha256=ab; sig=cd", at: "t" });
  ledger.record("bb".repeat(32), { kind: "not-delivered", status: 502, at: "t" });

  it("returns the receipt for a delivered pact and admits a failed one", async () => {
    expect(await answerChallenge(challenge("AA".repeat(32)), ledger)).toEqual({ status: 200, body: { pactId: "aa".repeat(32), deliveryReceipt: "sha256=ab; sig=cd" } });
    expect(await answerChallenge(challenge("bb".repeat(32)), ledger)).toEqual({ status: 200, body: { pactId: "bb".repeat(32), delivered: false, status: 502 } });
  });

  it("answers 404, never 'not delivered', for a pact it does not know", async () => {
    const answer = await answerChallenge(challenge("cc".repeat(32)), ledger);
    expect(answer.status).toBe(404);
    expect(answer.body).not.toHaveProperty("delivered");
  });

  it("answers 503 when the ledger cannot be read, and 400 for a malformed challenge", async () => {
    expect((await answerChallenge(challenge("aa".repeat(32)), { record: () => {}, lookup: () => Promise.reject(new Error("down")) })).status).toBe(503);
    expect((await answerChallenge({ pactId: "aa".repeat(32) }, ledger)).status).toBe(400);
    expect((await answerChallenge(challenge("not-hex"), ledger)).status).toBe(400);
    expect((await answerChallenge(null, ledger)).status).toBe(400);
  });
});

describe("Hono: paid request, then the verifier's challenge", () => {
  let ledger: MemoryDeliveryLedger;
  let app: Hono;
  /** Routes the verifier's real client into the Hono app. */
  const viaApp: typeof fetch = async (input, init) => app.request(String(input).replace("https://seller.test", ""), init as RequestInit);

  beforeEach(() => {
    clearTerminalPacts();
    ledger = new MemoryDeliveryLedger();
    app = new Hono();
    const paywall = pactHono(routeOptions, configWith(ledger), facilitator());
    app.use("/ok", paywall);
    app.get("/ok", (c) => c.json({ answer: 42 }));
    app.use("/broken", paywall);
    app.get("/broken", (c) => c.json({ error: "upstream down" }, 502));
    app.post("/aeacus/challenge", challengeHandlerHono(ledger));
  });

  async function pay(path: string, _nonce: string): Promise<{ res: Response; pactId: string }> {
    const res = await app.request(path, { headers: { "PAYMENT-SIGNATURE": (await paymentFor()).header } });
    const pactId = [...ledger["records"].keys()].at(-1)!;
    return { res, pactId };
  }

  it("a delivered pact: the verifier gets back the same receipt the buyer saw, signed over the body", async () => {
    const { res, pactId } = await pay("/ok", "1");
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    const result = await challengeNonDelivery(pactId, { sellerWebhookUrl: "https://seller.test/aeacus/challenge", fetchImpl: viaApp });
    expect(result.status).toBe("delivered");
    expect(result.deliveryReceipt).toBe(res.headers.get(DELIVERY_HEADER));
    const parsed = parseDeliveryHeader(result.deliveryReceipt!)!;
    expect(parsed.bodySha256).toBe(createHash("sha256").update(body).digest("hex"));
    const d = { chainId: CHAIN_ID, pactContract: PACT_CONTRACT };
    expect(await verifyDelivery(d, pactId, body, result.deliveryReceipt!, deliveryAddress)).toBe(true);
  });

  it("a paid request the seller failed: the verifier hears an admission, and may deny", async () => {
    const { res, pactId } = await pay("/broken", "2");
    expect(res.status).toBe(502);
    expect(res.headers.get(DELIVERY_HEADER)).toBeNull();
    const result = await challengeNonDelivery(pactId, { sellerWebhookUrl: "https://seller.test/aeacus/challenge", fetchImpl: viaApp });
    expect(result.status).toBe("deny");
  });

  it("a pact this seller never served: no verdict, whatever the buyer claims", async () => {
    const result = await challengeNonDelivery("dd".repeat(32), { sellerWebhookUrl: "https://seller.test/aeacus/challenge", fetchImpl: viaApp });
    expect(result.status).toBe("unanswered");
  });
});

describe("Express: the same protocol over a real socket", () => {
  let server: Server;
  let base: string;
  const ledger = new MemoryDeliveryLedger();

  beforeAll(async () => {
    clearTerminalPacts();
    const app = express();
    const paywall = pact(routeOptions, configWith(ledger), facilitator());
    app.get("/ok", paywall, (_req, res) => {
      res.json({ answer: 42 });
    });
    app.get("/broken", paywall, (_req, res) => {
      res.status(500).json({ error: "crashed" });
    });
    app.post("/aeacus/challenge", express.json(), challengeHandler(ledger));
    server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const latestPact = () => [...ledger["records"].keys()].at(-1)!;
  const viaSocket: typeof fetch = (input, init) => fetch(String(input).replace("https://seller.test", base), init);

  it("records a delivery and a failure, and answers each the way the verifier reads it", async () => {
    const ok = await fetch(`${base}/ok`, { headers: { "PAYMENT-SIGNATURE": (await paymentFor()).header } });
    expect(ok.status).toBe(200);
    await ok.arrayBuffer();
    const delivered = latestPact();
    const broken = await fetch(`${base}/broken`, { headers: { "PAYMENT-SIGNATURE": (await paymentFor()).header } });
    expect(broken.status).toBe(500);
    await broken.arrayBuffer();
    const failed = latestPact();
    expect(failed).not.toBe(delivered);

    const url = "https://seller.test/aeacus/challenge";
    expect((await challengeNonDelivery(delivered, { sellerWebhookUrl: url, fetchImpl: viaSocket })).deliveryReceipt).toBe(ok.headers.get(DELIVERY_HEADER));
    expect((await challengeNonDelivery(failed, { sellerWebhookUrl: url, fetchImpl: viaSocket })).status).toBe("deny");
    expect((await challengeNonDelivery("ee".repeat(32), { sellerWebhookUrl: url, fetchImpl: viaSocket })).status).toBe("unanswered");
  });
});
