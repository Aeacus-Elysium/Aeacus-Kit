/**
 * K-25: a facilitator that throws is answered, not crashed on. Pinned: a rejected payment is a 402, the
 * seller's own bad credentials or an outage is a 502 that says whether anyone was charged, the handler
 * never runs, and Express and Hono answer the same.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { Hono } from "hono";
import { pact, clearTerminalPacts } from "../src/express.ts";
import { pactHono } from "../src/hono.ts";
import { classifyFacilitatorError } from "../src/paywall.ts";
import { config, exactRoute as route, fakeFacilitator, paymentFor } from "./fixtures.ts";

let payment: string;

/** The shape the x402 client throws for a non-2xx facilitator answer. */
const httpError = (statusCode: number, fields: Record<string, unknown> = {}) => Object.assign(new Error(`facilitator ${statusCode}`), { statusCode, ...fields });

const cases: { name: string; verify?: () => Promise<unknown>; settle?: () => Promise<unknown>; status: number; body: Record<string, unknown> }[] = [
  { name: "a payment the facilitator rejects (400)", verify: () => Promise.reject(httpError(400, { isValid: false, invalidReason: "insufficient_funds" })), status: 402, body: { error: "insufficient_funds" } },
  { name: "the seller's own credentials refused (401)", verify: () => Promise.reject(httpError(401, { invalidReason: "missing_auth_header" })), status: 502, body: { error: "payment_not_processed", reason: "missing_auth_header", charged: false } },
  { name: "a facilitator outage at verify", verify: () => Promise.reject(new Error("fetch failed")), status: 502, body: { error: "payment_not_processed", stage: "verify", charged: false } },
  { name: "a settlement the facilitator refused (400)", settle: () => Promise.reject(httpError(400, { success: false, errorReason: "transaction_failed" })), status: 402, body: { error: "transaction_failed" } },
  { name: "an outage during settle: charge unknown, retry is safe", settle: () => Promise.reject(httpError(504)), status: 502, body: { error: "settlement_unconfirmed", stage: "settle", charged: "unknown" } },
];

function facilitator(c: (typeof cases)[number]) {
  return fakeFacilitator({ ...(c.verify ? { verify: c.verify } : {}), ...(c.settle ? { settle: c.settle } : {}) });
}


let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  clearTerminalPacts();
  payment = (await paymentFor()).header;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe.each(cases)("$name", (c) => {
  it("Hono answers it without running the handler", async () => {
    const handler = vi.fn((ctx) => ctx.json({ served: true }));
    const app = new Hono();
    app.use("/r", pactHono(route, config(), facilitator(c)));
    app.post("/r", handler);
    const res = await app.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": payment } });
    expect(res.status).toBe(c.status);
    if (c.status === 402) expect(res.headers.get("payment-required")).toBeTruthy();
    expect(await res.json()).toMatchObject(c.body);
    expect(handler).not.toHaveBeenCalled();
  });

  it("Express answers it the same way", async () => {
    const handler = vi.fn((_req, res) => res.json({ served: true }));
    const app = express();
    app.post("/r", pact(route, config(), facilitator(c)), handler);
    const server: Server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/r`, { method: "POST", headers: { "PAYMENT-SIGNATURE": payment } });
      expect(res.status).toBe(c.status);
      expect(await res.json()).toMatchObject(c.body);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

it("does not settle after a verify outage", async () => {
  const fac = facilitator(cases[2]!);
  const app = new Hono();
  app.use("/r", pactHono(route, config(), fac));
  app.post("/r", (ctx) => ctx.json({}));
  await app.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": payment } });
  expect(fac.settle).not.toHaveBeenCalled();
});

it("classifies by status and body, not by message", () => {
  expect(classifyFacilitatorError(httpError(403))).toEqual({ kind: "unavailable", reason: "facilitator_refused_seller" });
  expect(classifyFacilitatorError(httpError(400))).toEqual({ kind: "unavailable", reason: "facilitator_unreachable" });
  expect(classifyFacilitatorError(httpError(422, { invalidReason: "invalid_signature" }))).toEqual({ kind: "rejected", reason: "invalid_signature" });
  expect(classifyFacilitatorError(undefined)).toEqual({ kind: "unavailable", reason: "facilitator_unreachable" });
});

describe("pact ids", () => {
  it("derives the pact from the signed terms and refuses a settlement that names another", async () => {
    const { header, pactId } = await paymentFor();
    const app = new Hono();
    app.use("/r", pactHono(route, config(), fakeFacilitator()));
    app.post("/r", (c) => c.json({}));
    const res = await app.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": header } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aeacus-pact")).toBe(pactId);

    const lying = fakeFacilitator({ settle: async () => ({ success: true, transaction: "0x01", network: "eip155:99901", payer: "0x", extensions: { aeacus: { pactId: "ff".repeat(32) } } }) });
    const app2 = new Hono();
    app2.use("/r", pactHono(route, config(), lying));
    app2.post("/r", (c) => c.json({ served: true }));
    const res2 = await app2.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": (await paymentFor()).header } });
    expect(res2.status).toBe(502);
    expect(await res2.json()).toMatchObject({ error: "settlement_unconfirmed", reason: "settled_pact_mismatch" });
  });

  it("refuses a payment for another seller or condition before calling the facilitator", async () => {
    const fac = fakeFacilitator();
    const app = new Hono();
    app.use("/r", pactHono({ ...route, condition: () => ({ kind: "http.ok", other: true }) }, config(), fac));
    app.post("/r", (c) => c.json({}));
    const res = await app.request("/r", { method: "POST", headers: { "PAYMENT-SIGNATURE": (await paymentFor()).header } });
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: "payment is not for this route's terms" });
    expect(fac.verify).not.toHaveBeenCalled();
  });
});
