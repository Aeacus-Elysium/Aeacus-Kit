/**
 * delivery receipt → evidence hash check → model reads (structured output) → rules decide
 * → envelope (+ attestation for escrow). ROADMAP V-02. Core-team-only path.
 *
 * A model refusal (stop_reason "refusal") yields no verdict: the pact falls back to its
 * silence policy rather than guessing.
 */
import { createHash } from "node:crypto";
import { deliveryMessage, sameAddress, toUnits, type Deployment, type PactTerms } from "@aeacus/core";
import { envelopeSignerFromKey, recoverDigestSigner, type EnvelopeSigner } from "@witness/core";
import type { EvidenceItem, VerdictEnvelope } from "./types.ts";
import { getRuleSet } from "./rules/index.ts";
import { getModelFreeRuleSet } from "./rules/model-free.ts";
import { llmAdapter } from "./models/llm.ts";
import type { ModelAdapter } from "./models/types.ts";
import { signVerdict, type SignedAttestation } from "./sign.ts";
import type { RuleDecision } from "./rules/types.ts";
import { challengeNonDelivery } from "./non-delivery.ts";

export interface PipelineInput {
  terms: PactTerms;
  evidence: EvidenceItem[];
  deliveryReceipt?: string;
  milestone: "delivery" | `dispute-${number}`;
  minAmount?: string;
}

export interface PipelineResult {
  envelope?: VerdictEnvelope;
  /** `verdict-v1 sha256=<hex> uri=<uri>` */
  envelopeRef?: string;
  /** Escrow only: the EIP-712 attestation and the verifier's signature, for `recordVerdict`. */
  attestation?: SignedAttestation;
  /** Base units owed to the seller (partial delivery). */
  amount: bigint;
  /** True when pact is below verify.minAmount threshold (receipt only, no envelope). */
  receiptOnly?: boolean;
}

export interface PipelineOptions {
  /** The verifier's key. Default: `VERIFIER_PRIVATE_KEY`. */
  signer?: EnvelopeSigner;
  modelAdapter?: ModelAdapter;
  fetchImpl?: typeof fetch;
  evidenceLoader?: (item: EvidenceItem) => Promise<Uint8Array>;
  /** Unix seconds of the latest block: stamped into escrow attestations as `issuedAt`. */
  issuedAt?: number;
  /** Disputes: when the payment was made (the pact's on-chain `openedAt`), unix seconds. */
  openedAt?: number;
  /** Disputes: the refund window that applies, in seconds (the seller's vault window when known). */
  refundWindowSeconds?: number;
  /** Public base URL serving `/v1/envelopes/<sha256>`, used in envelope references. */
  envelopeBaseUrl?: string;
  /** How long to wait for the seller's delivery challenge answer. */
  nonDeliveryTimeoutMs?: number;
  /**
   * The pact's own seller's challenge endpoint, from a source the requester can't edit (ADR-020).
   * Without it, a request with no delivery receipt gets no verdict.
   */
  sellerWebhookUrl?: string;
}

/** `sha256=<hex>; sig=<0x 65-byte signature>`, as the seller middleware writes `X-Aeacus-Delivery`. */
export function parseDeliveryHeader(header: string): { bodySha256: string; signature: string } | null {
  const match = /^\s*sha256=([0-9a-fA-F]{64});\s*sig=(0x[0-9a-fA-F]{130})\s*$/.exec(header);
  if (!match || !match[1] || !match[2]) return null;
  return { bodySha256: match[1].toLowerCase(), signature: match[2] };
}

/** The request itself did not check out (receipt, evidence): nothing is signed and the pact still waits. */
export interface RefusedInput {
  refused: string;
}

export async function runPipeline(
  input: PipelineInput,
  options?: PipelineOptions,
): Promise<PipelineResult | "no-verdict" | "no-delivery-receipt" | RefusedInput> {
  const { terms, evidence, milestone } = input;
  let deliveryReceipt = input.deliveryReceipt;

  // Resolve verifier signing key
  let signer = options?.signer;
  if (!signer) {
    const secret = process.env.VERIFIER_PRIVATE_KEY;
    // Never sign with a throwaway key: its verdicts would be rejected on-chain or, worse, trusted.
    if (!secret) throw new Error("VERIFIER_PRIVATE_KEY is not set");
    signer = envelopeSignerFromKey(`0x${secret.trim().replace(/^0x/, "")}` as `0x${string}`);
  }
  const verifierAddress = signer.address;
  // The terms were checked against the chain before the pipeline runs, so they name the real deployment.
  const deployment: Deployment = { chainId: terms.chainId, pactContract: terms.pactContract };
  const sign = (decision: RuleDecision) =>
    signVerdict({ terms, decision, evidence, signer: signer!, deployment, milestone, issuedAt: options?.issuedAt, envelopeBaseUrl: options?.envelopeBaseUrl });

  const model = options?.modelAdapter ?? llmAdapter;
  const capUnits = toUnits(terms.cap);

  // Check the refund window for disputes (ROADMAP P7-05, FR-S6): judged at the latest block time.
  if (milestone.startsWith("dispute-") && options?.openedAt !== undefined && options.issuedAt !== undefined) {
    const window = options.refundWindowSeconds ?? terms.refundWindowSeconds;
    if (options.issuedAt > options.openedAt + window) {
      // Not a judgement about the delivery, so nothing is signed: a signed DENY here would read as one.
      return { refused: `the refund window closed: ${new Date(options.issuedAt * 1000).toISOString()} is past payment at ${new Date(options.openedAt * 1000).toISOString()} + ${window}s` };
    }
  }

  // 1. Delivery receipt check
  if (!deliveryReceipt) {
    // Challenge seller for delivery receipt
    const challengeRes = await challengeNonDelivery(terms.pactId, {
      ...(options?.sellerWebhookUrl ? { sellerWebhookUrl: options.sellerWebhookUrl } : {}),
      fetchImpl: options?.fetchImpl,
      timeoutMs: options?.nonDeliveryTimeoutMs,
    });
    if (challengeRes.status === "delivered" && challengeRes.deliveryReceipt) {
      deliveryReceipt = challengeRes.deliveryReceipt;
    } else if (challengeRes.status === "unanswered") {
      // ADR-020: without an answer from the pact's own seller there is no verdict; escrow falls to
      // its silence policy. Signing DENY here would let anyone refund a pact the seller delivered.
      return "no-delivery-receipt";
    } else {
      // The seller's own endpoint answered without a receipt: non-delivery DENY (FR-V6)
      const denyDecision: RuleDecision = {
        verdict: "DENY",
        amount: 0n,
        criteria: [
          {
            id: "delivery_receipt",
            verifier: verifierAddress,
            result: "FAIL",
            code: "TASK_NOT_DONE",
            reason: challengeRes.reason ?? "No delivery receipt provided by seller",
            mandatory: true,
          },
        ],
        reasons: ["TASK_NOT_DONE"],
        policyVersion: "aeacus/delivery@1",
      };

      const signRes = await sign(denyDecision);

      return {
        envelope: signRes.envelope,
        envelopeRef: signRes.envelopeRef,
        attestation: signRes.attestation,
        amount: 0n,
      };
    }
  }

  // Verify delivery receipt format
  // A receipt or evidence the requester sent that does not check out is the requester's problem, never the
  // seller's failure to deliver: refuse the request and sign nothing. Signing a DENY here would let a buyer (or
  // anyone who knows the terms) keep a good delivery and take the escrow back by sending garbage first.
  const parsedReceipt = parseDeliveryHeader(deliveryReceipt);
  if (!parsedReceipt) return { refused: "the delivery receipt is not a valid X-Aeacus-Delivery header" };

  // The receipt must be signed by the seller's declared delivery key (FR-V2, ARCHITECTURE §4.3)
  // and cover a body the buyer actually submitted as evidence.
  const receiptProblem = checkDeliveryReceipt(terms, parsedReceipt, evidence, deployment);
  if (receiptProblem) return { refused: receiptProblem };

  // V-09: Below verify.minAmount, skip model verification; return receipt-only outcome.
  const minAmount = input.minAmount ?? terms.verify?.minAmount;
  if (minAmount) {
    const minUnits = toUnits(minAmount);
    if (capUnits < minUnits) {
      return {
        receiptOnly: true,
        amount: capUnits,
      };
    }
  }

  // 2. Evidence hash verification
  const evidencePayloads: { mimeType: string; data: Uint8Array }[] = [];
  for (const item of evidence) {
    if (!/^[0-9a-f]{64}$/i.test(item.sha256)) return { refused: `invalid evidence sha256 for ${item.uri}` };

    if (options?.evidenceLoader) {
      const data = await options.evidenceLoader(item);
      const computedHash = createHash("sha256").update(data).digest("hex");
      if (computedHash.toLowerCase() !== item.sha256.toLowerCase()) {
        return { refused: `evidence at ${item.uri} hashes to ${computedHash}, not the ${item.sha256} given` };
      }
      evidencePayloads.push({ mimeType: item.mimeType, data });
    } else {
      evidencePayloads.push({
        mimeType: item.mimeType,
        data: Buffer.from(`evidence for ${item.uri}`),
      });
    }
  }

  // 3. Select rule set by condition.kind
  const kind = String(terms.condition["kind"] ?? "document.translation");

  // 3a. Conditions decided without a model (V-16): the delivered body, bound by the receipt, decides.
  const modelFree = getModelFreeRuleSet(kind);
  if (modelFree) {
    const deliveredIndex = evidence.findIndex((e) => e.sha256.toLowerCase() === parsedReceipt.bodySha256);
    // Bytes count only when they were loaded and checked against their hash above; the placeholder
    // payload used without a loader is not the delivery.
    const bytes = options?.evidenceLoader && deliveredIndex >= 0 ? (evidencePayloads[deliveredIndex]?.data ?? null) : null;
    const decided = modelFree.decide({ bodySha256: parsedReceipt.bodySha256, bytes }, terms.condition, capUnits);
    if ("needs" in decided) return "no-verdict";
    const signed = await sign(decided);
    return { envelope: signed.envelope, envelopeRef: signed.envelopeRef, attestation: signed.attestation, amount: decided.amount };
  }

  const ruleSet = getRuleSet(kind);
  if (!ruleSet) {
    const denyDecision: RuleDecision = {
      verdict: "DENY",
      amount: 0n,
      criteria: [
        {
          id: "condition_kind",
          verifier: verifierAddress,
          result: "FAIL",
          code: "CONDITION_MISMATCH",
          reason: `No verifier rule set registered for condition kind "${kind}"`,
          mandatory: true,
        },
      ],
      reasons: ["CONDITION_MISMATCH"],
      policyVersion: "aeacus/rules@1",
    };

    const signRes = await sign(denyDecision);

    return {
      envelope: signRes.envelope,
      envelopeRef: signRes.envelopeRef,
      attestation: signRes.attestation,
      amount: 0n,
    };
  }

  // 4. Model reads evidence into structured output
  const instructions = `${ruleSet.instructions ? `${ruleSet.instructions}\n\n` : ""}Evaluate delivered evidence for condition ${JSON.stringify(terms.condition)}`;
  const reading = await model.read(ruleSet.modelOutput, instructions, evidencePayloads);

  if (reading === "refusal") {
    // A model refusal yields no verdict (silence policy applies)
    return "no-verdict";
  }

  // 5. Deterministic rule evaluation
  const decision = ruleSet.decide(reading.output, terms.condition, capUnits);

  // 6. Sign envelope and attestation
  const signRes = await sign(decision);

  return {
    envelope: signRes.envelope,
    envelopeRef: signRes.envelopeRef,
    attestation: signRes.attestation,
    amount: decision.amount,
  };
}

/** Returns why a parsed delivery receipt is unacceptable, or null when it is valid. */
export function checkDeliveryReceipt(
  terms: PactTerms,
  receipt: { bodySha256: string; signature: string },
  evidence: EvidenceItem[],
  deployment: Deployment = { chainId: terms.chainId, pactContract: terms.pactContract },
): string | null {
  if (!terms.deliveryKey) return "pact terms carry no seller delivery key";
  if (!/^0x[0-9a-fA-F]{130}$/.test(receipt.signature)) return "delivery receipt signature is not 65 bytes";
  const signer = recoverDigestSigner(deliveryMessage(deployment, terms.pactId, receipt.bodySha256), receipt.signature);
  if (!signer || !sameAddress(signer, terms.deliveryKey)) return "delivery receipt is not signed by the seller's delivery key";
  if (!evidence.some((e) => e.sha256.toLowerCase() === receipt.bodySha256)) {
    return "no evidence item matches the body hash in the delivery receipt";
  }
  return null;
}
