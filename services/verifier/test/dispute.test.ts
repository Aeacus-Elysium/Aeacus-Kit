import { describe, it, expect } from "vitest";
import { runPipeline } from "../src/pipeline.ts";
import { clearIssuedAttestations } from "../src/sign.ts";
import { BUYER, makeTerms, newSigner } from "./fixtures.ts";

describe("Verifier Dispute Milestones (P7-05, FR-S6)", () => {
  const sellerKey = newSigner();
  const verifierKey = newSigner();
  const baseTerms = makeTerms({
    mode: "escrow",
    condition: { kind: "document.translation", sourceText: "hello", targetLang: "es" },
    verifier: verifierKey.address,
    deliveryKey: sellerKey.address,
    verdictDeadline: 1_800_000_600,
    settleDeadline: 1_800_003_600,
    refundWindowSeconds: 3_600,
  });
  const evidence = [
    { type: "document" as const, uri: "dispute://reason", sha256: "00".repeat(32), mimeType: "application/json", uploader: BUYER, createdAt: new Date().toISOString() },
  ];
  const OPENED = 1_800_000_000;

  it("produces a new envelope without producing a new on-chain attestation", async () => {
    clearIssuedAttestations();
    const result = await runPipeline(
      { terms: baseTerms, evidence, milestone: "dispute-1" },
      {
        signer: verifierKey,
        issuedAt: OPENED + 600,
        openedAt: OPENED,
        refundWindowSeconds: 3_600,
        // The seller's own endpoint answers without a receipt, so the verdict is a DENY (ADR-020).
        sellerWebhookUrl: "https://seller.test/webhook",
        fetchImpl: async () => new Response(JSON.stringify({ delivered: false }), { status: 200 }),
      },
    );
    if (result === "no-verdict" || result === "no-delivery-receipt" || "refused" in result) throw new Error(`expected a verdict, got ${result}`);
    expect(result.envelope!.milestoneId).toBe("dispute-1");
    expect(result.envelope!.verifier).toBe(verifierKey.address);
    // Disputes produce new envelopes, never new attestations.
    expect(result.attestation).toBeUndefined();
  });

  it("refuses (signs nothing for) a dispute submitted after the refund window closed, judged at block time", async () => {
    const result = await runPipeline(
      { terms: baseTerms, evidence, milestone: "dispute-2" },
      { signer: verifierKey, issuedAt: OPENED + 3_601, openedAt: OPENED, refundWindowSeconds: 3_600 },
    );
    expect(result).toMatchObject({ refused: expect.stringContaining("refund window closed") });
  });

  it("uses the shorter window it is given, not the one in the terms", async () => {
    const result = await runPipeline(
      { terms: { ...baseTerms, refundWindowSeconds: 10 ** 9 }, evidence, milestone: "dispute-3" },
      { signer: verifierKey, issuedAt: OPENED + 3_601, openedAt: OPENED, refundWindowSeconds: 3_600 },
    );
    expect(result).toMatchObject({ refused: expect.stringContaining("refund window closed") });
  });
});
