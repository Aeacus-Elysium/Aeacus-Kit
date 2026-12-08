import { secp256k1 } from "@noble/curves/secp256k1";
import { bytesToHex, getAddress, hashMessage, hexToBytes, isHex, type Hex } from "viem";
import { publicKeyToAddress } from "viem/accounts";
import { z } from "zod";
import { hashCanonical } from "./canonical.ts";
import { Address, EvidenceType, sameAddress } from "./condition.ts";
import { CriterionResultSchema, VerdictSchema, VerifierType } from "./criteria.ts";

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/, "not a sha256 hex digest");
/** A 65-byte secp256k1 signature r ‖ s ‖ v, 0x-prefixed. */
const Signature65 = z.string().regex(/^0x[0-9a-fA-F]{130}$/, "not a 65-byte signature");

export const EvidenceItemSchema = z.object({
  type: EvidenceType,
  /** Where the blob lives (private storage URL, IPFS CID...). Never the blob itself. */
  uri: z.string().min(1),
  sha256: Hex64,
  mimeType: z.string().min(1),
  /** Address of whoever uploaded it. */
  uploader: z.string().min(1),
  createdAt: z.iso.datetime(),
});
export type EvidenceItem = z.infer<typeof EvidenceItemSchema>;

/**
 * Field names follow the Trustless Work `VerificationEnvelope` research sketch
 * (agentic-escrow-research, research-notes/verification-and-evidence-envelope-2026-09-21.md)
 * so their tooling can read ours. `conditionHash` is our one addition: it binds
 * the verdict to the frozen condition.
 */
export const VerificationEnvelopeSchema = z.object({
  agreementId: z.string().min(1),
  milestoneId: z.string().min(1),
  verifier: Address,
  verifierType: VerifierType,
  criteria: z.array(CriterionResultSchema),
  evidence: z.array(EvidenceItemSchema),
  proofHash: Hex64,
  signature: Signature65,
  verdict: VerdictSchema,
  timestamp: z.iso.datetime(),
  conditionHash: Hex64,
});
export type VerificationEnvelope = z.infer<typeof VerificationEnvelopeSchema>;

export type UnsignedEnvelope = Omit<VerificationEnvelope, "signature" | "proofHash">;

/**
 * Domain prefix of the signed text. The text is then signed as an EIP-191 personal message, whose own
 * "\x19Ethereum Signed Message" prefix means the signature can never be replayed as a transaction or as
 * EIP-712 typed data (a pact verdict attestation, a permit).
 */
export const SIGNING_DOMAIN = "conditional-release-verdict-v1:";

/** Signs a 32-byte digest synchronously. `address` is the EVM address of the key. */
export interface EnvelopeSigner {
  readonly address: string;
  signDigest(digest: Hex): Hex;
}

/** An envelope signer from a raw secp256k1 private key (0x + 64 hex). */
export function envelopeSignerFromKey(privateKey: Hex): EnvelopeSigner {
  if (!isHex(privateKey) || privateKey.length !== 66) throw new Error("private key must be 0x followed by 64 hex characters");
  const pub = bytesToHex(secp256k1.getPublicKey(hexToBytes(privateKey), false));
  const address = getAddress(publicKeyToAddress(pub));
  return {
    address,
    signDigest(digest) {
      const sig = secp256k1.sign(hexToBytes(digest), hexToBytes(privateKey), { lowS: true });
      return `${bytesToHex(sig.toCompactRawBytes())}${(27 + sig.recovery).toString(16)}` as Hex;
    },
  };
}

/** What was evaluated: the condition and the evidence, nothing else. */
export function computeProofHash(conditionHash: string, evidence: EvidenceItem[]): string {
  return hashCanonical({ conditionHash, evidence: evidence.map((e) => e.sha256).sort() });
}

/** The text the verifier signs: domain + hash of the whole envelope minus the signature. */
export function signingPayload(envelope: Omit<VerificationEnvelope, "signature">): string {
  const { signature: _ignored, ...rest } = envelope as VerificationEnvelope;
  return SIGNING_DOMAIN + hashCanonical(rest);
}

/** The EIP-191 digest of `signingPayload`: what a (remote) signer signs. */
export function envelopeDigest(envelope: Omit<VerificationEnvelope, "signature">): Hex {
  return hashMessage(signingPayload(envelope));
}

/** The envelope with its proofHash filled in, ready for `envelopeDigest` and an external signer. */
export function prepareEnvelope(unsigned: UnsignedEnvelope): Omit<VerificationEnvelope, "signature"> {
  return { ...unsigned, proofHash: computeProofHash(unsigned.conditionHash, unsigned.evidence) };
}

/** Builds and signs an envelope. `verifier` must be the signer's address. */
export function signEnvelope(unsigned: UnsignedEnvelope, signer: EnvelopeSigner | Hex): VerificationEnvelope {
  const key = typeof signer === "string" ? envelopeSignerFromKey(signer) : signer;
  if (!sameAddress(unsigned.verifier, key.address)) {
    throw new Error("envelope.verifier must be the signing key's address");
  }
  const body = prepareEnvelope(unsigned);
  const signature = key.signDigest(envelopeDigest(body));
  return VerificationEnvelopeSchema.parse({ ...body, signature });
}

/** Recovers the address that signed `digest`, or null for a malformed or non-canonical signature. */
export function recoverDigestSigner(digest: Hex, signature: string): string | null {
  try {
    const bytes = hexToBytes(signature as Hex);
    if (bytes.length !== 65) return null;
    const v = bytes[64]!;
    const recovery = v >= 27 ? v - 27 : v;
    if (recovery !== 0 && recovery !== 1) return null;
    const sig = secp256k1.Signature.fromCompact(bytes.slice(0, 64)).addRecoveryBit(recovery);
    if (sig.hasHighS()) return null;
    return getAddress(publicKeyToAddress(bytesToHex(sig.recoverPublicKey(hexToBytes(digest)).toRawBytes(false))));
  } catch {
    return null;
  }
}

export type EnvelopeCheck = { ok: true } | { ok: false; reason: string };

/** Anyone can check an envelope: schema, proofHash and the verifier's secp256k1 signature. */
export function verifyEnvelope(candidate: unknown): EnvelopeCheck {
  const parsed = VerificationEnvelopeSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: `schema: ${parsed.error.issues[0]?.message ?? "invalid"}` };
  const env = parsed.data;

  if (computeProofHash(env.conditionHash, env.evidence) !== env.proofHash) {
    return { ok: false, reason: "proofHash does not match condition and evidence" };
  }
  const { signature, ...body } = env;
  const signer = recoverDigestSigner(envelopeDigest(body), signature);
  return signer !== null && sameAddress(signer, env.verifier)
    ? { ok: true }
    : { ok: false, reason: "signature does not verify against verifier" };
}
