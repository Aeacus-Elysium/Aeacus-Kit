/**
 * Signs the verdict-v1 envelope and, for escrow, exactly one EIP-712 `VerdictAttestation` per pact, with the
 * verifier's secp256k1 key (the address the pact contract checks). Core-team-only path. ROADMAP V-05.
 */
import { conditionHash as computeConditionHash, verdictMessage, type Deployment, type PactTerms, type VerdictAttestation } from "@aeacus/core";
import { computeProofHash, signEnvelope, type EnvelopeSigner, type UnsignedEnvelope } from "@witness/core";
import type { EvidenceItem, VerdictEnvelope } from "./types.ts";
import type { RuleDecision } from "./rules/types.ts";
import { withoutTrailingSlashes } from "./config.ts";

/** Invariant: exactly one attestation per pact id (per process; the store enforces it across restarts). */
const issuedAttestations = new Set<string>();

export function hasIssuedAttestation(pactId: string): boolean {
  return issuedAttestations.has(pactId.toLowerCase());
}

export function clearIssuedAttestations(): void {
  issuedAttestations.clear();
}

export interface SignPipelineParams {
  terms: PactTerms;
  decision: RuleDecision;
  evidence: EvidenceItem[];
  /** The verifier's key: signs envelopes and attestations. */
  signer: EnvelopeSigner;
  /** The pact contract the attestation is for (its EIP-712 domain). Default: the terms' chain and contract, which were checked against the chain. */
  deployment?: Deployment;
  milestone: "delivery" | `dispute-${number}`;
  /** Unix seconds of the latest block: the attestation's `issuedAt` (the contract needs openedAt ≤ issuedAt ≤ now). */
  issuedAt?: number;
  /** Public base URL that serves `/v1/envelopes/<sha256>`; without one the reference is a `urn:`. */
  envelopeBaseUrl?: string;
}

export interface SignedAttestation {
  attestation: VerdictAttestation;
  /** 65-byte EIP-712 signature by the verifier, for `AeacusPact.recordVerdict`. */
  signature: string;
}

export interface SignPipelineResult {
  envelope: VerdictEnvelope;
  envelopeRef: string;
  envelopeSha256: string;
  attestation?: SignedAttestation;
}

export async function signVerdict(params: SignPipelineParams): Promise<SignPipelineResult> {
  const { terms, decision, evidence, signer, milestone, issuedAt, envelopeBaseUrl } = params;
  const deployment = params.deployment ?? { chainId: terms.chainId, pactContract: terms.pactContract };

  // Sign only the hash of the condition the rules judged; a caller-chosen hash would let an easy
  // condition stand in for the pact's real one (ADR-019).
  const condHash = computeConditionHash(terms.condition);
  if (terms.conditionHash && terms.conditionHash.toLowerCase() !== condHash) {
    throw new Error("terms.conditionHash is not the hash of terms.condition; refusing to sign");
  }
  if (decision.verdict === "ALLOW" && (decision.amount <= 0n)) throw new Error("an ALLOW verdict needs a positive amount");
  if (decision.verdict === "DENY" && decision.amount !== 0n) throw new Error("a DENY verdict carries no amount");

  const unsigned: UnsignedEnvelope = {
    agreementId: terms.pactId,
    milestoneId: milestone,
    verifier: signer.address,
    verifierType: "automated_agent",
    criteria: decision.criteria,
    evidence,
    verdict: { decision: decision.verdict, reasons: decision.reasons, policyVersion: decision.policyVersion },
    timestamp: new Date().toISOString(),
    conditionHash: condHash,
  };

  const envelope = signEnvelope(unsigned, signer);
  const envelopeSha256 = computeProofHash(condHash, evidence);
  // Point only at a server that will serve the envelope; otherwise say it isn't served (urn:).
  const envelopeUri = envelopeBaseUrl ? `${withoutTrailingSlashes(envelopeBaseUrl)}/v1/envelopes/${envelopeSha256}` : `urn:aeacus:envelope:${envelopeSha256}`;
  const envelopeRef = `verdict-v1 sha256=${envelopeSha256} uri=${envelopeUri}`;

  let attestation: SignedAttestation | undefined;

  // Escrow pacts get exactly one on-chain attestation (delivery milestone only). Disputes produce new
  // envelopes, never new attestations (ROADMAP P7-05, FR-S6).
  if (terms.mode === "escrow" && milestone === "delivery") {
    const pactIdLower = terms.pactId.toLowerCase();
    if (issuedAttestations.has(pactIdLower)) throw new Error(`Attestation already issued for pact ${terms.pactId}. Only one attestation per pact allowed.`);
    if (issuedAt === undefined) throw new Error("an escrow attestation needs the latest block time (issuedAt)");
    if (decision.amount > (1n << 256n) - 1n) throw new Error("amount does not fit uint256");
    const a: VerdictAttestation = {
      pactId: terms.pactId,
      conditionHash: condHash,
      envelopeHash: envelopeSha256,
      verdict: decision.verdict,
      amount: decision.amount.toString(),
      issuedAt,
    };
    const signature = signer.signDigest(verdictMessage(deployment, a));
    issuedAttestations.add(pactIdLower);
    attestation = { attestation: a, signature };
  }

  return { envelope, envelopeRef, envelopeSha256, ...(attestation ? { attestation } : {}) };
}
