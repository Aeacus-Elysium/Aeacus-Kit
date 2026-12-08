/**
 * V-16: conditions decided without a model. Pinned: each kind decides from the delivered body alone, a
 * condition that claims something the verifier cannot enforce is refused, a missing body is "no verdict"
 * rather than a guess, and through the real pipeline the model is never asked.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PactTerms } from "@aeacus/core";
import { BUYER, makeTerms, newSigner, receiptFor } from "./fixtures.ts";
import { runPipeline } from "../src/index.ts";
import { clearIssuedAttestations } from "../src/sign.ts";
import { checkSchema, fileSha256, getModelFreeRuleSet, httpOk, jsonSchema, validate } from "../src/rules/model-free.ts";

const CAP = 1_000_000n; // 1 USDC in base units
const bytes = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const delivered = (body: string | null, hash?: string) => ({ bodySha256: hash ?? sha(bytes(body ?? "")), bytes: body == null ? null : bytes(body) });

describe("file.sha256", () => {
  const file = bytes("the dataset");
  it("pays when the body is the named file and refuses any other", () => {
    const yes = fileSha256.decide({ bodySha256: sha(file), bytes: null }, { kind: "file.sha256", sha256: sha(file).toUpperCase() }, CAP);
    expect(yes).toMatchObject({ verdict: "ALLOW", amount: CAP, reasons: ["OK"], policyVersion: "aeacus/file.sha256@1" });
    const no = fileSha256.decide(delivered("something else"), { kind: "file.sha256", sha256: sha(file) }, CAP);
    expect(no).toMatchObject({ verdict: "DENY", amount: 0n, reasons: ["TASK_NOT_DONE"] });
  });

  it("needs no bytes: the signed receipt's hash is enough", () => {
    expect("verdict" in fileSha256.decide({ bodySha256: sha(file), bytes: null }, { kind: "file.sha256", sha256: sha(file) }, CAP)).toBe(true);
  });

  it("refuses a condition without a valid hash", () => {
    expect(fileSha256.decide(delivered("x"), { kind: "file.sha256", sha256: "abc" }, CAP)).toMatchObject({ verdict: "DENY", reasons: ["CONDITION_MISMATCH"] });
  });
});

describe("http.ok", () => {
  it("pays for a non-empty body by default, within any size bounds", () => {
    expect(httpOk.decide(delivered("ok"), { kind: "http.ok" }, CAP)).toMatchObject({ verdict: "ALLOW", amount: CAP });
    expect(httpOk.decide(delivered(""), { kind: "http.ok" }, CAP)).toMatchObject({ verdict: "DENY" });
    expect(httpOk.decide(delivered("x".repeat(50)), { kind: "http.ok", minBytes: 10, maxBytes: 40 }, CAP)).toMatchObject({ verdict: "DENY" });
    expect(httpOk.decide(delivered("x".repeat(20)), { kind: "http.ok", minBytes: 10, maxBytes: 40 }, CAP)).toMatchObject({ verdict: "ALLOW" });
  });

  it("claims success, never a status code: a receipt is only signed for a 2xx answer", () => {
    const d = httpOk.decide(delivered("ok"), { kind: "http.ok" }, CAP);
    if ("needs" in d) throw new Error("expected a decision");
    expect(d.criteria.find((c) => c.id === "success")!.reason).toContain("answered with success");
    expect(d.criteria.map((c) => c.reason).join(" ")).not.toMatch(/\b(200|201|204)\b/);
  });

  it("refuses bad bounds, and gives no verdict without the bytes", () => {
    expect(httpOk.decide(delivered("ok"), { kind: "http.ok", minBytes: 10, maxBytes: 5 }, CAP)).toMatchObject({ verdict: "DENY", reasons: ["CONDITION_MISMATCH"] });
    expect(httpOk.decide(delivered("ok"), { kind: "http.ok", maxBytes: -1 }, CAP)).toMatchObject({ reasons: ["CONDITION_MISMATCH"] });
    expect(httpOk.decide({ bodySha256: "00".repeat(32), bytes: null }, { kind: "http.ok" }, CAP)).toMatchObject({ needs: "bytes" });
  });
});

describe("json.schema", () => {
  const schema = {
    type: "object",
    required: ["city", "tempC", "readings"],
    additionalProperties: false,
    properties: {
      city: { type: "string", minLength: 2 },
      tempC: { type: "number", minimum: -90, maximum: 60 },
      unit: { enum: ["C"] },
      readings: { type: "array", minItems: 1, items: { type: "integer" } },
    },
  };
  const condition = { kind: "json.schema", schema };

  it("pays for JSON that matches", () => {
    expect(jsonSchema.decide(delivered(JSON.stringify({ city: "Lagos", tempC: 31.5, readings: [30, 31] })), condition, CAP)).toMatchObject({ verdict: "ALLOW", amount: CAP });
  });

  it("names every mismatch with its path", () => {
    const d = jsonSchema.decide(delivered(JSON.stringify({ city: "L", tempC: 99, readings: [1.5], extra: true })), condition, CAP);
    if ("needs" in d) throw new Error("expected a decision");
    expect(d.verdict).toBe("DENY");
    const reason = d.criteria.find((c) => c.id === "schema")!.reason;
    expect(reason).toContain("$.city is 1 characters, at least 2 required");
    expect(reason).toContain("$.tempC is 99, at most 60 allowed");
    expect(reason).toContain("$.readings[0] is number, expected integer");
    expect(reason).toContain("$.extra is not allowed");
  });

  it("denies a body that is not JSON, or too large, and gives no verdict without the bytes", () => {
    expect(jsonSchema.decide(delivered("not json"), condition, CAP)).toMatchObject({ verdict: "DENY", reasons: ["DOCUMENT_ILLEGIBLE"] });
    expect(jsonSchema.decide(delivered(JSON.stringify({ city: "Lagos" })), { ...condition, maxBytes: 5 }, CAP)).toMatchObject({ verdict: "DENY" });
    expect(jsonSchema.decide({ bodySha256: "00".repeat(32), bytes: null }, condition, CAP)).toMatchObject({ needs: "bytes" });
  });

  it("refuses a schema with a keyword it does not enforce, so nobody believes it is enforced", () => {
    expect(checkSchema({ type: "string", pattern: "^(a+)+$" }, 0)).toContain('"pattern"');
    expect(checkSchema({ type: "object", properties: { x: { format: "email" } } }, 0)).toContain('property "x"');
    expect(checkSchema({ type: "frog" }, 0)).toContain("unknown type");
    expect(jsonSchema.decide(delivered("{}"), { kind: "json.schema", schema: { pattern: "x" } }, CAP)).toMatchObject({ verdict: "DENY", reasons: ["CONDITION_MISMATCH"] });
  });

  it("bounds nesting, in the schema and in what it walks", () => {
    let deep: Record<string, unknown> = { type: "object" };
    for (let i = 0; i < 40; i++) deep = { type: "object", properties: { a: deep } };
    expect(checkSchema(deep, 0)).toContain("nested more than 32");
    const errors: string[] = [];
    validate(Array.from({ length: 500 }, () => "x"), { type: "array", items: { type: "integer" } }, "$", errors, 0);
    expect(errors.length).toBe(50);
  });

  it("treats an integer as a number, and compares enum and const by value", () => {
    const errors: string[] = [];
    validate({ n: 3, k: { a: 1 } }, { type: "object", properties: { n: { type: "number" }, k: { const: { a: 1 } } } }, "$", errors, 0);
    expect(errors).toEqual([]);
  });
});

it("knows exactly the three kinds, and nothing inherited from Object", () => {
  expect(["file.sha256", "http.ok", "json.schema"].every((k) => getModelFreeRuleSet(k))).toBe(true);
  expect(getModelFreeRuleSet("toString")).toBeUndefined();
  expect(getModelFreeRuleSet("document.translation")).toBeUndefined();
});

describe("through the real pipeline", () => {
  const sellerKey = newSigner();
  const verifierKey = newSigner();
  const body = bytes(JSON.stringify({ city: "Lagos", tempC: 31, readings: [30] }));
  const bodySha = sha(body);
  const terms = (condition: Record<string, unknown>): PactTerms =>
    makeTerms({ condition, resourceUrl: "https://seller.test/weather", verifier: verifierKey.address, deliveryKey: sellerKey.address });
  // Receipts are bound to the pact id, which commits to the condition: sign for the condition under test.
  const receipt = (hash = bodySha, condition: Record<string, unknown> = { kind: "http.ok" }) => receiptFor(terms(condition), hash, sellerKey);
  const evidence = [{ type: "document" as const, uri: "https://blob.test/body", sha256: bodySha, mimeType: "application/json", uploader: BUYER, createdAt: new Date().toISOString() }];
  const model = { name: "spy", read: vi.fn() };

  beforeEach(() => {
    clearIssuedAttestations();
    model.read.mockReset();
  });

  it("signs an ALLOW for matching JSON without asking the model", async () => {
    const result = await runPipeline(
      { terms: terms({ kind: "json.schema", schema: { type: "object", required: ["city"] } }), evidence, deliveryReceipt: receipt(bodySha, { kind: "json.schema", schema: { type: "object", required: ["city"] } }), milestone: "delivery" },
      { signer: verifierKey, evidenceLoader: async () => body, modelAdapter: model as never },
    );
    if (typeof result === "string" || "refused" in result) throw new Error(`expected a verdict, got ${JSON.stringify(result)}`);
    expect(result.envelope!.verdict.decision).toBe("ALLOW");
    expect(result.envelope!.verdict.policyVersion).toBe("aeacus/json.schema@1");
    expect(result.amount).toBe(1_000_000n);
    expect(model.read).not.toHaveBeenCalled();
  });

  it("signs a DENY for a file that is not the one named, from the receipt alone", async () => {
    const result = await runPipeline(
      { terms: terms({ kind: "file.sha256", sha256: "ab".repeat(32) }), evidence, deliveryReceipt: receipt(bodySha, { kind: "file.sha256", sha256: "ab".repeat(32) }), milestone: "delivery" },
      { signer: verifierKey, modelAdapter: model as never },
    );
    if (typeof result === "string" || "refused" in result) throw new Error(`expected a verdict, got ${JSON.stringify(result)}`);
    expect(result.envelope!.verdict.decision).toBe("DENY");
    expect(result.amount).toBe(0n);
    expect(model.read).not.toHaveBeenCalled();
  });

  it("gives no verdict, not a guess, when a kind needs the bytes and they were not loaded", async () => {
    const result = await runPipeline(
      { terms: terms({ kind: "http.ok" }), evidence, deliveryReceipt: receipt(), milestone: "delivery" },
      { signer: verifierKey, modelAdapter: model as never },
    );
    expect(result).toBe("no-verdict");
    expect(model.read).not.toHaveBeenCalled();
  });

  it("still refuses a receipt the seller did not sign, before any rule runs", async () => {
    const forged = receiptFor(terms({ kind: "http.ok" }), bodySha, newSigner());
    const result = await runPipeline(
      { terms: terms({ kind: "http.ok" }), evidence, deliveryReceipt: forged, milestone: "delivery" },
      { signer: verifierKey, evidenceLoader: async () => body, modelAdapter: model as never },
    );
    // Refused, nothing signed: a forged receipt is the requester's problem, not the seller's failure.
    expect(result).toMatchObject({ refused: expect.any(String) });
  });
});
