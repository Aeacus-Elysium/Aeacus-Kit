import { describe, it, expect, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverTypedDataAddress } from "viem";
import { envelopeSignerFromKey, signEnvelope, type UnsignedEnvelope } from "@witness/core";
import { DiscoveryBazaar, GateManual, NoVerdictError, ReputationIdentity, VerdictExistsError, VerdictRequestError, VerifierWitness, WalletKeypair, type PactTerms, type SellerListing } from "../src/index.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;
const [S1, S2, S3, V] = [addr(), addr(), addr(), addr()];

const sampleListings: SellerListing[] = [
  { resourceUrl: "https://seller1.test/api/translate", seller: S1, mode: "exact-refund", price: "0.25", verifier: V, refundWindowSeconds: 86_400, refundFloat: "100" },
  { resourceUrl: "https://seller2.test/api/ocr", seller: S2, mode: "escrow", price: "1", verifier: V, silence: "refund", refundWindowSeconds: 0 },
  { resourceUrl: "https://seller3.test/api/translate-pro", seller: S3, mode: "escrow", price: "5", verifier: V, silence: "pay", refundWindowSeconds: 0 },
];

describe("DiscoveryBazaar", () => {
  it("filters listings by query text", async () => {
    const results = await new DiscoveryBazaar({ listings: sampleListings }).search({ query: "translate" });
    expect(results.map((r) => r.resourceUrl)).toEqual(["https://seller1.test/api/translate", "https://seller3.test/api/translate-pro"]);
  });

  it("filters listings by maxPrice and modes", async () => {
    const results = await new DiscoveryBazaar({ listings: sampleListings }).search({ query: "", maxPrice: "1", modes: ["escrow"] });
    expect(results.map((r) => r.resourceUrl)).toEqual(["https://seller2.test/api/ocr"]);
  });

  it("fetches the catalog from a Bazaar URL", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ listings: sampleListings }), { status: 200 }));
    const results = await new DiscoveryBazaar({ bazaarUrl: "https://bazaar.test/", fetchImpl }).search({ query: "ocr" });
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("https://bazaar.test/api/catalog");
    expect(results).toHaveLength(1);
    expect(results[0]?.seller).toBe(S2);
  });

  it("has no default catalog: it says what to configure", async () => {
    const saved = process.env.BAZAAR_URL;
    delete process.env.BAZAAR_URL;
    try {
      await expect(new DiscoveryBazaar().search({ query: "" })).rejects.toThrow(/no catalog configured/);
    } finally {
      if (saved !== undefined) process.env.BAZAAR_URL = saved;
    }
  });
});

describe("ReputationIdentity", () => {
  it("ranks listings without changing their order (identity baseline)", async () => {
    const ranked = await new ReputationIdentity().rank(sampleListings);
    expect(ranked).toHaveLength(3);
    expect(ranked[0]?.score).toBe(1.0);
    expect(ranked[0]?.explanation).toContain("identity");
    expect(ranked.map((r) => r.resourceUrl)).toEqual(sampleListings.map((l) => l.resourceUrl));
  });
});

describe("GateManual", () => {
  const req = (amount: string) => ({ agent: S1, amount, asset: "USDC" as const });

  it("approves within maxAutoApproveAmount and refuses above it, to the base unit", async () => {
    const gate = new GateManual({ maxAutoApproveAmount: "10" });
    expect(await gate.approveBudget(req("10"))).toEqual({ approved: true });
    expect(await gate.approveBudget(req("10.000001"))).toMatchObject({ approved: false, reason: expect.stringMatching(/over the auto-approve limit/) });
  });

  it("delegates to a promptHandler", async () => {
    const promptHandler = vi.fn(async () => false);
    expect(await new GateManual({ promptHandler }).approveBudget(req("1"))).toMatchObject({ approved: false });
    expect(promptHandler).toHaveBeenCalledOnce();
  });

  it("refuses when no budget policy is configured (fails closed)", async () => {
    expect(await new GateManual().approveBudget(req("0.01"))).toMatchObject({ approved: false, reason: expect.stringMatching(/no budget policy/) });
  });
});

describe("WalletKeypair", () => {
  it("generates a random key, or loads one with or without 0x", () => {
    const fresh = new WalletKeypair();
    expect(fresh.address()).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(new WalletKeypair(fresh.privateKey()).address()).toBe(fresh.address());
    expect(new WalletKeypair(fresh.privateKey().slice(2)).address()).toBe(fresh.address());
  });

  it("signs EIP-712 data that recovers to its address", async () => {
    const wallet = new WalletKeypair();
    const typed = {
      domain: { name: "Permit2", chainId: 99901, verifyingContract: "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const },
      types: { Ping: [{ name: "n", type: "uint256" }] },
      primaryType: "Ping" as const,
      message: { n: 7n },
    };
    const signature = await wallet.signer.signTypedData(typed);
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(wallet.address());
  });
});

describe("VerifierWitness", () => {
  const verifierKey = generatePrivateKey();
  const verifierSigner = envelopeSignerFromKey(verifierKey);
  const terms: PactTerms = {
    pactId: "01".repeat(32),
    mode: "escrow",
    chainId: 99901,
    pactContract: addr(),
    buyer: S1,
    seller: S2,
    resourceUrl: "https://seller.test/api/translate",
    cap: "1",
    nonce: "1",
    conditionHash: "02".repeat(32),
    condition: { type: "exact" },
    verifier: verifierSigner.address,
    metered: false,
    verdictDeadline: 1_800_000_600,
    settleDeadline: 1_800_003_600,
    refundWindowSeconds: 0,
  };
  const answer = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

  it("needs a verifier URL", () => {
    const saved = process.env.VERIFIER_URL;
    delete process.env.VERIFIER_URL;
    try {
      expect(() => new VerifierWitness()).toThrow(/verifierUrl/);
    } finally {
      if (saved !== undefined) process.env.VERIFIER_URL = saved;
    }
  });

  it("fills the evidence fields the verifier requires and sends the milestone", async () => {
    const fetchImpl = answer(202, { verdict: null, reason: "model_refusal" });
    const verifier = new VerifierWitness({ verifierUrl: "https://verifier.test/", fetchImpl });
    await expect(verifier.requestVerdict({ terms, evidence: [{ uri: "https://blob.test/doc.pdf", sha256: "AB".repeat(32), mimeType: "application/pdf" }], milestone: "dispute-2" })).rejects.toBeInstanceOf(NoVerdictError);
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("https://verifier.test/v1/verdicts");
    const sent = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body)) as { milestone: string; evidence: Record<string, unknown>[] };
    expect(sent.milestone).toBe("dispute-2");
    expect(sent.evidence[0]).toMatchObject({ type: "document", sha256: "ab".repeat(32), uploader: terms.buyer });
    expect(typeof sent.evidence[0]!.createdAt).toBe("string");
  });

  it("returns the decision with the amount in decimal USDC", async () => {
    const fetchImpl = answer(201, { envelope: { verdict: { decision: "ALLOW" } }, envelopeRef: `verdict-v1 sha256=${"ee".repeat(32)}`, amount: "750000", attestation: { a: 1 } });
    expect(await new VerifierWitness({ verifierUrl: "https://v.test", fetchImpl }).requestVerdict({ terms, evidence: [] })).toEqual({
      verdict: "ALLOW",
      amount: "0.75",
      envelopeRef: `verdict-v1 sha256=${"ee".repeat(32)}`,
      envelope: { verdict: { decision: "ALLOW" } },
      attestation: { a: 1 },
    });
  });

  it("maps 409, 4xx, receipt-only and malformed answers to errors that say what happened", async () => {
    const ask = (fetchImpl: typeof fetch) => new VerifierWitness({ verifierUrl: "https://v.test", fetchImpl }).requestVerdict({ terms, evidence: [] });
    await expect(ask(answer(409, { envelopeSha256: "aa".repeat(32) }))).rejects.toBeInstanceOf(VerdictExistsError);
    await expect(ask(answer(422, { error: "terms_mismatch", problems: ["seller differs from chain"] }))).rejects.toThrow(/terms_mismatch: seller differs from chain/);
    await expect(ask(answer(422, { error: "x" }))).rejects.toBeInstanceOf(VerdictRequestError);
    await expect(ask(answer(201, { receiptOnly: true }))).rejects.toThrow(/below_min_amount/);
    await expect(ask(answer(201, { envelope: { verdict: { decision: "MAYBE" } } }))).rejects.toThrow(/without a decision/);
    await expect(ask(answer(201, { envelope: { verdict: { decision: "DENY" } }, envelopeRef: "r", amount: "-1" }))).rejects.toThrow(/without an amount/);
  });

  describe("verifyEnvelope", () => {
    const unsigned = (verifier: string): UnsignedEnvelope => ({
      agreementId: "pact_01",
      milestoneId: "delivery",
      verifier,
      verifierType: "model_evaluator",
      criteria: [{ id: "crit_1", verifier, result: "PASS", code: "OK", reason: "Translation meets criteria", mandatory: true }],
      evidence: [],
      verdict: { decision: "ALLOW", reasons: ["OK"], policyVersion: "1" },
      timestamp: new Date().toISOString(),
      conditionHash: "0a".repeat(32),
    });

    it("accepts a correctly signed envelope from the configured verifier", async () => {
      const envelope = signEnvelope(unsigned(verifierSigner.address), verifierSigner);
      const v = new VerifierWitness({ verifierUrl: "https://v.test", verifierAddress: verifierSigner.address.toLowerCase(), fetchImpl: answer(200, envelope) });
      expect(await v.verifyEnvelope("ref")).toBe(true);
    });

    it("rejects a tampered envelope, another verifier's envelope, and unreachable verifiers", async () => {
      const envelope = signEnvelope(unsigned(verifierSigner.address), verifierSigner);
      const tampered = { ...envelope, verdict: { ...envelope.verdict, decision: "DENY" } };
      expect(await new VerifierWitness({ verifierUrl: "https://v.test", fetchImpl: answer(200, tampered) }).verifyEnvelope("ref")).toBe(false);

      const other = envelopeSignerFromKey(generatePrivateKey());
      const foreign = signEnvelope(unsigned(other.address), other);
      expect(await new VerifierWitness({ verifierUrl: "https://v.test", verifierAddress: verifierSigner.address, fetchImpl: answer(200, foreign) }).verifyEnvelope("ref")).toBe(false);

      const down = vi.fn<typeof fetch>(async () => Promise.reject(new Error("ECONNREFUSED")));
      expect(await new VerifierWitness({ verifierUrl: "https://v.test", fetchImpl: down }).verifyEnvelope("ref")).toBe(false);
    });
  });
});
