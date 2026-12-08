import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  AeacusExtraSchema,
  BaseUnits,
  CertificateSchema,
  DecimalAmount,
  DeliveryReceiptSchema,
  EvmAddress,
  Hex64,
  ModeSchema,
  PactStateSchema,
  PactTermsSchema,
  sameAddress,
  SilenceSchema,
  STATE_CODE,
  TRANSITION_CODE,
  TransitionSchema,
  UsageVoucherSchema,
  VerdictAttestationSchema,
  VerdictSchema,
} from "../src/schemas.ts";

const hex = "a".repeat(64);
const A = "0x1111111111111111111111111111111111111111";
const B = "0xAbCdEf0123456789aBcDeF0123456789ABCDEF01";
const sig = "0x" + "ab".repeat(65);

const extra = {
  version: 1,
  mode: "escrow",
  condition: { kind: "document.translation", lang: "pt", minPages: 1 },
  deliveryKey: A,
  verifier: B,
  verifierUrl: "https://verifier.example",
  pactContract: A,
  chainId: 99901,
  silence: "refund",
  deadlines: { verdictSeconds: 600, settleSeconds: 3600 },
  refundWindowSeconds: 86_400,
};

const terms = {
  pactId: hex,
  mode: "escrow",
  chainId: 99901,
  pactContract: A,
  buyer: A,
  seller: B,
  resourceUrl: "https://seller.example/translate",
  cap: "1.25",
  nonce: "18446744073709551615",
  conditionHash: hex,
  condition: { kind: "document.translation" },
  verifier: B,
  metered: false,
  silence: "pay",
  verdictDeadline: 1_800_000_600,
  settleDeadline: 1_800_003_600,
  refundWindowSeconds: 0,
};

const attestation = { pactId: hex, conditionHash: hex, envelopeHash: hex, verdict: "ALLOW", amount: "750000", issuedAt: 1_800_000_000 };

const certificate = {
  pactId: hex,
  transition: "settled",
  toSeller: "0.75",
  toBuyer: "0.25",
  envelopeHash: hex,
  leaf: hex,
  leafInput: { transition: "settled", toSellerUnits: "750000", toBuyerUnits: "250000", envelopeHash: hex, timestamp: 1_800_000_000 },
  status: "anchored",
  proof: [hex, hex],
  batchId: 1,
  root: hex,
  receiptAnchor: A,
  chainId: 99901,
  txs: [{ stage: "opened", hash: "0x" + hex }],
};

type Case = [name: string, schema: z.ZodType, valid: unknown[], invalid: unknown[]];

const cases: Case[] = [
  ["Hex64", Hex64, [hex, "0".repeat(64)], ["A".repeat(64), "a".repeat(63), "a".repeat(65), "0x" + hex]],
  ["EvmAddress", EvmAddress, [A, B, B.toLowerCase()], [A.slice(0, 41), A.slice(2), "0x" + "g".repeat(40), "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR", ""]],
  ["DecimalAmount", DecimalAmount, ["0", "1", "1.5", "0.000001"], ["-1", "1.1234567", "1e5", ".5", ""]],
  ["BaseUnits", BaseUnits, ["0", "115792089237316195423570985008687907853269984665640564039457584007913129639935"], ["1.5", "", "-5", "abc"]],
  ["ModeSchema", ModeSchema, ["exact-refund", "escrow"], ["allowance", "ESCROW"]],
  ["PactStateSchema", PactStateSchema, ["funded", "paid", "allowed", "denied", "settled", "released", "refunded"], ["expired", "open"]],
  ["TransitionSchema", TransitionSchema, ["paid", "settled", "released", "refunded"], ["funded"]],
  ["VerdictSchema", VerdictSchema, ["ALLOW", "DENY"], ["allow", "PARTIAL"]],
  ["SilenceSchema", SilenceSchema, ["refund", "pay"], ["extend"]],
  ["AeacusExtraSchema", AeacusExtraSchema,
    [extra, { ...extra, mode: "exact-refund", silence: undefined, deadlines: undefined, refundVault: B, verify: { minAmount: "0.10" } }],
    [
      { ...extra, version: 2 },
      { ...extra, mode: "allowance" },
      { ...extra, verifierUrl: "not a url" },
      { ...extra, deadlines: { verdictSeconds: 0, settleSeconds: 1 } },
      { ...extra, deadlines: { verdictSeconds: 600, settleSeconds: 600 } },
      { ...extra, pactContract: "C" + "A".repeat(55) },
      { ...extra, chainId: 0 },
    ]],
  ["PactTermsSchema", PactTermsSchema, [terms],
    [{ ...terms, nonce: "-1" }, { ...terms, cap: "1.1234567" }, { ...terms, buyer: "bad" }, { ...terms, settleDeadline: -1 }, { ...terms, chainId: undefined }]],
  ["VerdictAttestationSchema", VerdictAttestationSchema, [attestation, { ...attestation, verdict: "DENY", amount: "0" }],
    [{ ...attestation, amount: "1.5" }, { ...attestation, verdict: "ok" }, { ...attestation, issuedAt: -1 }]],
  ["UsageVoucherSchema", UsageVoucherSchema, [{ pactId: hex, units: 0 }, { pactId: hex, units: 4_294_967_295 }],
    [{ pactId: hex, units: -1 }, { pactId: hex, units: 4_294_967_296 }, { pactId: "x", units: 1 }]],
  ["DeliveryReceiptSchema", DeliveryReceiptSchema, [{ pactId: hex, bodySha256: hex, signature: sig }],
    [{ pactId: hex, bodySha256: hex, signature: "" }, { pactId: hex, bodySha256: hex, signature: "c2ln" }, { pactId: hex, bodySha256: "x", signature: sig }]],
  ["CertificateSchema", CertificateSchema,
    [certificate, { ...certificate, status: "pending", proof: undefined, batchId: undefined, root: undefined, envelopeHash: undefined, leafInput: undefined }],
    [{ ...certificate, status: "done" }, { ...certificate, transition: "funded" }, { ...certificate, proof: ["x"] }, { ...certificate, chainId: undefined }]],
];

describe.each(cases)("%s", (_name, schema, valid, invalid) => {
  it.each(valid.map((v) => [v]))("accepts %j", (value) => {
    expect(schema.safeParse(value).success).toBe(true);
  });
  it.each(invalid.map((v) => [v]))("rejects %j", (value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });
});

describe("codes", () => {
  it("TRANSITION_CODE matches AeacusReceiptAnchor transitions", () => {
    expect(TRANSITION_CODE).toEqual({ paid: 1, settled: 2, released: 3, refunded: 4 });
    for (const t of TransitionSchema.options) expect(TRANSITION_CODE[t]).toBeTypeOf("number");
  });
  it("STATE_CODE matches AeacusPact.State", () => {
    expect(STATE_CODE).toEqual({ none: 0, funded: 1, allowed: 2, denied: 3, settled: 4, released: 5, paid: 6 });
  });
});

describe("sameAddress", () => {
  it("ignores checksum case and rejects missing values", () => {
    expect(sameAddress(B, B.toLowerCase())).toBe(true);
    expect(sameAddress(A, B)).toBe(false);
    expect(sameAddress(undefined, A)).toBe(false);
    expect(sameAddress(null, null)).toBe(false);
  });
});
