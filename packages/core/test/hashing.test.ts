import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  canonicalize,
  conditionHash,
  deliveryMessage,
  fromBytes32,
  nonceFromIdempotencyKey,
  openPermitTypedData,
  pactId,
  permit2NonceForPact,
  receiptLeaf,
  toBytes32,
  usageMessage,
  verdictMessage,
  verdictTypedData,
} from "../src/hashing.ts";
import { accountFromKey, isTypedSignatureBy } from "../src/signing.ts";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const hex = (c: string) => c.repeat(64);
const d = { chainId: 99901, pactContract: C };

describe("canonicalize / conditionHash", () => {
  it("sorts keys, drops undefined, keeps arrays in order", () => {
    expect(canonicalize({ b: 1, a: [2, undefined, "x"], c: undefined })).toBe('{"a":[2,null,"x"],"b":1}');
  });
  it("hashes the canonical form with sha256", () => {
    const condition = { kind: "document.translation", lang: "pt" };
    expect(conditionHash(condition)).toBe(createHash("sha256").update('{"kind":"document.translation","lang":"pt"}').digest("hex"));
    expect(conditionHash({ lang: "pt", kind: "document.translation" })).toBe(conditionHash(condition));
  });
  it("refuses non-finite numbers", () => expect(() => canonicalize({ x: Number.NaN })).toThrow());
});

describe("ids", () => {
  it("nonceFromIdempotencyKey is the first 8 bytes of sha256", () => {
    const digest = createHash("sha256").update("order-42").digest();
    expect(nonceFromIdempotencyKey("order-42")).toBe(digest.readBigUInt64BE(0));
    expect(nonceFromIdempotencyKey("order-42")).not.toBe(nonceFromIdempotencyKey("order-43"));
  });

  const base = { chainId: 99901, pactContract: C, buyer: A, seller: B, nonce: 7n, conditionHash: hex("a") };
  it("pactId binds every field, chain and deployment included", () => {
    const id = pactId(base);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(pactId({ ...base, buyer: A.toUpperCase().replace("0X", "0x") })).toBe(id);
    for (const change of [{ chainId: 99801 }, { pactContract: A }, { buyer: B }, { seller: A }, { nonce: 8n }, { conditionHash: hex("b") }]) {
      expect(pactId({ ...base, ...change })).not.toBe(id);
    }
  });

  it("bytes32 conversions", () => {
    expect(toBytes32(hex("A"))).toBe(`0x${hex("a")}`);
    expect(fromBytes32(`0x${hex("b")}`)).toBe(hex("b"));
    expect(() => toBytes32("abc")).toThrow();
    expect(permit2NonceForPact(hex("0").slice(0, 63) + "5")).toBe(5n);
  });
});

describe("EIP-712 messages", () => {
  const attestation = { pactId: hex("1"), conditionHash: hex("2"), envelopeHash: hex("3"), verdict: "ALLOW" as const, amount: "500000", issuedAt: 1_800_000_000 };

  it("are bound to chain and deployment", () => {
    const m = verdictMessage(d, attestation);
    expect(verdictMessage({ ...d, chainId: 99801 }, attestation)).not.toBe(m);
    expect(verdictMessage({ ...d, pactContract: A }, attestation)).not.toBe(m);
    expect(verdictMessage(d, { ...attestation, verdict: "DENY" })).not.toBe(m);
    expect(verdictMessage(d, { ...attestation, amount: "500001" })).not.toBe(m);
  });

  it("distinguish message kinds over the same fields", () => {
    expect(usageMessage(d, { pactId: hex("1"), units: 3 })).not.toBe(deliveryMessage(d, hex("1"), hex("0").slice(0, 63) + "3"));
  });

  it("verify signatures from the right key only", async () => {
    const signer = privateKeyToAccount(generatePrivateKey());
    const typed = verdictTypedData(d, attestation);
    const signature = await signer.signTypedData(typed);
    expect(await isTypedSignatureBy(typed, signature, signer.address)).toBe(true);
    expect(await isTypedSignatureBy(typed, signature, A)).toBe(false);
    expect(await isTypedSignatureBy(verdictTypedData(d, { ...attestation, amount: "1" }), signature, signer.address)).toBe(false);
    expect(await isTypedSignatureBy(typed, "0xdead", signer.address)).toBe(false);
    expect(hashTypedData(typed)).toBe(verdictMessage(d, attestation));
  });

  it("the Permit2 witness carries the full pact terms", () => {
    const params = {
      buyer: A as `0x${string}`, seller: B as `0x${string}`, cap: 1_000_000n, nonce: 1n, conditionHash: toBytes32(hex("a")),
      unitPrice: 0n, meterKey: "0x0000000000000000000000000000000000000000" as `0x${string}`, silence: 1, verdictDeadline: 10n, settleDeadline: 20n,
    };
    const ctx = { chainId: 99901, permit2: A, token: B, pactContract: C, nonce: 9n, deadline: 100n };
    const base = hashTypedData(openPermitTypedData(ctx, params));
    expect(hashTypedData(openPermitTypedData(ctx, { ...params, settleDeadline: 21n }))).not.toBe(base);
    expect(hashTypedData(openPermitTypedData({ ...ctx, pactContract: A }, params))).not.toBe(base);
  });
});

describe("receiptLeaf", () => {
  it("is sha256 over the packed fields", () => {
    const leaf = receiptLeaf({ pactId: hex("1"), transition: "settled", toSeller: 5n, toBuyer: 6n, envelopeHash: null, timestamp: 7 });
    const expected = createHash("sha256")
      .update(Buffer.concat([
        Buffer.from("aeacus-receipt-v1"),
        Buffer.from(hex("1"), "hex"),
        Buffer.from("00000002", "hex"),
        Buffer.from((5n).toString(16).padStart(64, "0"), "hex"),
        Buffer.from((6n).toString(16).padStart(64, "0"), "hex"),
        Buffer.alloc(32),
        Buffer.from("0000000000000007", "hex"),
      ]))
      .digest("hex");
    expect(leaf).toBe(expected);
    expect(receiptLeaf({ pactId: hex("1"), transition: 2, toSeller: "5", toBuyer: "6", timestamp: 7n })).toBe(expected);
  });
});

describe("accountFromKey", () => {
  it("accepts keys with or without 0x and rejects others", () => {
    const key = generatePrivateKey();
    expect(accountFromKey(key.slice(2)).address).toBe(privateKeyToAccount(key).address);
    expect(() => accountFromKey("S" + "A".repeat(55))).toThrow();
  });
});
