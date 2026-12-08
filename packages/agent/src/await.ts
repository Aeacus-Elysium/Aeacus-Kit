/** Evidence → verdict → terminal state. ROADMAP K-08. */
import type { PactState, VerdictAttestation } from "@aeacus/core";
import { submitPactCall } from "@aeacus/contracts-client/submit";
import type { VerdictOutput } from "@aeacus/adapters";
import { readPact, rpcPactReader } from "./pact-read.ts";
import type { Pact } from "./buy.ts";
import type { AeacusConfig } from "./client.ts";

export interface AwaitOptions {
  until?: "verdict" | "terminal";
  timeoutMs?: number;
  pollIntervalMs?: number;
  evidence?: { uri: string; sha256: string; mimeType: string }[];
  pactReader?: (pactId: string) => Promise<PactState>;
}

export async function awaitPact(
  config: AeacusConfig,
  pact: Pact,
  options?: AwaitOptions,
): Promise<PactState> {
  const until = options?.until ?? "terminal";
  const evidence = options?.evidence ?? [];
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const pollIntervalMs = options?.pollIntervalMs ?? 500;

  if (evidence.length === 0) {
    throw new Error(
      "agent.await needs evidence: publish what the seller delivered (pact.body) where the verifier can read it, and pass " +
        "{ evidence: [{ uri, sha256: <sha256 of pact.body>, mimeType }] }",
    );
  }
  const verdictOutput = await config.adapters.verifier.requestVerdict({
    terms: pact.terms,
    evidence,
    deliveryReceipt: pact.deliveryReceipt,
  });

  if (pact.terms.mode === "escrow") await settleVerdictOnChain(config, pact, verdictOutput);
  const refundedNow = pact.terms.mode === "exact-refund" && verdictOutput.verdict === "DENY" ? await claimExactRefund(config, pact, verdictOutput) : false;

  if (until === "verdict") {
    return verdictOutput.verdict === "ALLOW" ? "allowed" : "denied";
  }
  if (refundedNow) return "refunded";

  const readState: (pactId: string) => Promise<PactState> =
    options?.pactReader ??
    config.pactReader ??
    (async (id: string) => {
      // A pact the contract does not have is an error, never "funded": inventing a state here would
      // tell an agent its money is still held when nothing was ever opened.
      const status = await readPact(config.chainReader ?? rpcPactReader(config), id);
      if (!status.found) throw new Error(status.reason);
      return status.state;
    });

  const deadline = Date.now() + timeoutMs;
  let currentState: PactState = pact.terms.mode === "exact-refund" ? "paid" : "funded";

  while (Date.now() <= deadline) {
    currentState = await readState(pact.terms.pactId);
    // An exact payment is final once recorded (`paid`); any refund comes from the seller's vault later.
    if (currentState === "settled" || currentState === "released" || currentState === "refunded" || currentState === "paid") {
      return currentState;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
  }

  // If deadline reached before terminal state, return the state that was observed (never invent one)
  return currentState;
}

/**
 * The verifier records escrow verdicts itself (and releases a DENY). If it could not, the buyer does it through the
 * facilitator: `recordVerdict` needs only the verifier's signature and `release` only ever pays the buyer, so
 * neither needs the buyer's key. Best effort: a failure here leaves the pact to its deadlines, which also refund.
 */
async function settleVerdictOnChain(config: AeacusConfig, pact: Pact, out: VerdictOutput): Promise<void> {
  const signed = out.attestation as { attestation: VerdictAttestation; signature: string } | undefined;
  const facilitatorUrl = config.facilitatorUrl ?? config.network.facilitatorUrl;
  if (!signed || !facilitatorUrl) return;
  const submit = {
    facilitatorUrl,
    network: `eip155:${config.network.chainId}`,
    ...(config.facilitatorApiKey ? { apiKey: config.facilitatorApiKey } : {}),
    ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
  };
  const pactId = pact.terms.pactId;
  try {
    if (!out.onChain?.recorded) {
      await submitPactCall({ function: "recordVerdict", pactId, attestation: signed.attestation, signature: signed.signature }, submit);
    }
    if (out.verdict === "DENY" && !out.onChain?.released) {
      await submitPactCall({ function: "release", pactId }, submit);
    }
  } catch (err) {
    console.error(JSON.stringify({ level: "warn", msg: "could not record the verdict on-chain", pactId, error: err instanceof Error ? err.message : String(err) }));
  }
}

/**
 * Exact-refund: a DENY has no on-chain effect, so the buyer sends the verifier-signed envelope to the seller's
 * refund URL (from its 402 terms), and the seller refunds from its vault float. Best effort: false when the seller
 * names no refund URL or the claim fails; the buyer still holds the envelope to claim again or dispute.
 */
async function claimExactRefund(config: AeacusConfig, pact: Pact, out: VerdictOutput): Promise<boolean> {
  const url = pact.terms.refundUrl;
  if (!url || !out.envelope) return false;
  try {
    const res = await (config.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope: out.envelope }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => ({}))) as { refunded?: boolean; error?: string };
    // 409 "already refunded" means the money is back too.
    return (res.ok && body.refunded === true) || (res.status === 409 && body.error === "already refunded");
  } catch {
    return false;
  }
}
