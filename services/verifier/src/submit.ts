/**
 * Sends `recordVerdict` / `release` through the facilitator's `POST /pact/submit`, which pays the gas.
 * ROADMAP V-06. Neither call needs anyone's authorization: the verdict carries the verifier's signature,
 * and `release` only ever returns funds to the buyer.
 */
import type { VerdictAttestation } from "@aeacus/core";
import { submitPactCall, type PactSubmitOptions } from "@aeacus/contracts-client/submit";

export interface SubmitOptions extends PactSubmitOptions {
  /** Required for `recordVerdict`. */
  attestation?: VerdictAttestation;
  /** The verifier's EIP-712 signature over the attestation. Required for `recordVerdict`. */
  signature?: string;
}

/** Returns the transaction hash. */
export async function submit(pactId: string, call: "recordVerdict" | "release", options: SubmitOptions): Promise<string> {
  const { attestation, signature, ...submitOptions } = options;
  try {
    if (call === "recordVerdict") {
      if (!attestation || !signature) throw new Error("recordVerdict needs the attestation and its signature");
      return (await submitPactCall({ function: "recordVerdict", pactId, attestation, signature }, submitOptions)).transaction;
    }
    return (await submitPactCall({ function: "release", pactId }, submitOptions)).transaction;
  } catch (err) {
    console.error(`[submit] ${call} for pact ${pactId} failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

/** What happened on-chain after a verdict was signed. */
export interface RecordOutcome {
  /** The `recordVerdict` transaction. */
  recorded?: string;
  /** DENY only: the `release` that returned the escrow to the buyer. */
  released?: string;
  /** Why recording (or releasing) failed; the buyer can still submit the attestation it was given. */
  error?: string;
}

/**
 * Records an escrow verdict on-chain through the facilitator and, for a DENY, releases the escrow to the buyer
 * straight away (`release` only ever pays the buyer, so anyone may send it). Never throws: a failure is reported
 * in the outcome, and the attestation in the response lets the buyer or seller submit it themselves.
 */
export async function recordVerdictOnChain(
  signed: { attestation: VerdictAttestation; signature: string },
  options: PactSubmitOptions & { releaseOnDeny?: boolean },
): Promise<RecordOutcome> {
  const { releaseOnDeny = true, ...submitOptions } = options;
  const pactId = signed.attestation.pactId;
  const out: RecordOutcome = {};
  try {
    out.recorded = await submit(pactId, "recordVerdict", { ...submitOptions, attestation: signed.attestation, signature: signed.signature });
    if (releaseOnDeny && signed.attestation.verdict === "DENY") out.released = await submit(pactId, "release", submitOptions);
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
  }
  return out;
}
