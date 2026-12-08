/**
 * Framework-neutral x402 paywall for Aeacus routes.
 *
 * No payment → 402. A payment is verified and settled by the facilitator before the route runs, so content
 * is never served for a payment that didn't land. The pact id is derived from the signed payment terms the
 * facilitator verified, and the settled transaction's own event must name the same pact.
 */
import { conditionHash, ExactPayloadSchema, PactPayloadSchema, pactId as derivePactId, sameAddress, SCHEMES } from "@aeacus/core";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  HTTPFacilitatorClient,
} from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";
import { buildPaymentRequired } from "./payment-required.ts";
import type { PactRouteOptions, ResolvedSellerConfig } from "./pact.ts";

/** x402 v2 request header carrying the payment; `X-PAYMENT` is accepted as the v1 name. */
export const PAYMENT_HEADERS = ["payment-signature", "x-payment"] as const;

export interface PaywallRequest {
  /** Absolute URL of the protected resource. */
  url: string;
  header(name: string): string | undefined;
}

export type PaywallOutcome =
  | { kind: "respond"; status: 402 | 409 | 502; headers: Record<string, string>; body: unknown }
  | { kind: "paid"; pactId: string; buyer: string; settlement: SettleResponse; headers: Record<string, string> };

export function facilitatorFor(cfg: ResolvedSellerConfig): FacilitatorClient {
  return new HTTPFacilitatorClient({
    url: cfg.facilitatorUrl,
    ...(cfg.facilitatorApiKey
      ? {
          createAuthHeaders: async () => {
            const h = { Authorization: `Bearer ${cfg.facilitatorApiKey}` };
            return { verify: h, settle: h, supported: h };
          },
        }
      : {}),
  });
}

/** What a thrown facilitator call means for the buyer. */
type FacilitatorFailure =
  /** The facilitator judged the payment and refused it: the buyer's problem, answered 402. */
  | { kind: "rejected"; reason: string }
  /** The facilitator refused the seller (401/403) or could not be reached: answered 502. */
  | { kind: "unavailable"; reason: string };

/**
 * The x402 client throws, rather than returns, for any non-2xx from the facilitator. A 4xx whose body is a
 * verdict on the payment (`isValid` / `success` false) is a rejection; a 401 or 403 means the seller's own
 * facilitator credentials are wrong; anything else (5xx, timeout, network) is an outage.
 */
export function classifyFacilitatorError(err: unknown): FacilitatorFailure {
  const e = (err ?? {}) as { statusCode?: unknown; invalidReason?: unknown; errorReason?: unknown };
  const status = typeof e.statusCode === "number" ? e.statusCode : undefined;
  const reason = typeof e.invalidReason === "string" ? e.invalidReason : typeof e.errorReason === "string" ? e.errorReason : undefined;
  if (status === 401 || status === 403) return { kind: "unavailable", reason: reason ?? "facilitator_refused_seller" };
  if (status !== undefined && status >= 400 && status < 500 && reason) return { kind: "rejected", reason };
  return { kind: "unavailable", reason: reason ?? "facilitator_unreachable" };
}

function facilitatorUnavailable(stage: "verify" | "settle", reason: string): PaywallOutcome {
  // Before settle nothing moved. If settle itself failed we cannot know; a signed payment settles at most
  // once (the pact id is unique on-chain), so the buyer can safely retry with the same payment.
  const body =
    stage === "verify"
      ? { error: "payment_not_processed", stage, reason, charged: false }
      : { error: "settlement_unconfirmed", stage, reason, charged: "unknown", retry: "send the same request with the same payment; it settles at most once" };
  console.warn(JSON.stringify({ level: "warn", msg: "facilitator call failed", stage, reason }));
  return { kind: "respond", status: 502, headers: {}, body };
}

function paymentRequired(pr: PaymentRequired, error?: string): PaywallOutcome {
  const body = error ? { ...pr, error } : pr;
  return { kind: "respond", status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(body) }, body };
}

/** The buyer, seller and nonce the payment signs for, from the payload itself. */
function signedTerms(scheme: string, payload: PaymentPayload): { buyer: string; seller: string; nonce: bigint; conditionHash: string } | null {
  const parsed = scheme === SCHEMES.escrow ? PactPayloadSchema.safeParse(payload.payload) : ExactPayloadSchema.safeParse(payload.payload);
  if (!parsed.success) return null;
  const p = parsed.data.params;
  return { buyer: p.buyer, seller: p.seller, nonce: BigInt(p.nonce), conditionHash: p.conditionHash.slice(2).toLowerCase() };
}

/**
 * Runs the paywall for one request. `isServed` lets the caller refuse a pact that already received its
 * content (checked before settling, so a repeat isn't charged twice).
 */
export async function processPayment<Req>(
  options: PactRouteOptions<Req>,
  raw: Req,
  req: PaywallRequest,
  cfg: ResolvedSellerConfig,
  facilitator: FacilitatorClient,
  isServed: (pactId: string) => boolean,
): Promise<PaywallOutcome> {
  const pr = buildPaymentRequired(options, raw, cfg, req.url);
  const header = PAYMENT_HEADERS.map((h) => req.header(h)).find(Boolean);
  if (!header) return paymentRequired(pr);

  let payload: PaymentPayload;
  try {
    payload = decodePaymentSignatureHeader(header);
  } catch {
    return paymentRequired(pr, "malformed payment header");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return paymentRequired(pr, "malformed payment header");
  // Always verify against this route's own terms, never the ones the client echoes back.
  const requirement = pr.accepts.find((r) => r.scheme === payload.accepted?.scheme && r.network === payload.accepted?.network);
  if (!requirement) return paymentRequired(pr, "payment does not match an accepted scheme");

  const terms = signedTerms(requirement.scheme, payload);
  if (!terms) return paymentRequired(pr, "malformed payment payload");
  const condition = (requirement.extra.aeacus as { condition: Record<string, unknown> }).condition;
  if (!sameAddress(terms.seller, cfg.sellerAddress) || terms.conditionHash !== conditionHash(condition)) {
    return paymentRequired(pr, "payment is not for this route's terms");
  }
  const pactId = derivePactId({ chainId: cfg.chainId, pactContract: cfg.pactContract, buyer: terms.buyer, seller: cfg.sellerAddress, nonce: terms.nonce, conditionHash: terms.conditionHash });
  if (isServed(pactId)) return { kind: "respond", status: 409, headers: {}, body: { error: `pact ${pactId} was already served` } };

  let verified: Awaited<ReturnType<FacilitatorClient["verify"]>>;
  try {
    verified = await facilitator.verify(payload, requirement);
  } catch (err) {
    const failure = classifyFacilitatorError(err);
    return failure.kind === "rejected" ? paymentRequired(pr, failure.reason) : facilitatorUnavailable("verify", failure.reason);
  }
  if (!verified.isValid) return paymentRequired(pr, verified.invalidReason ?? "payment rejected");
  if (!verified.payer || !sameAddress(verified.payer, terms.buyer)) return paymentRequired(pr, "facilitator verified another payer");

  let settlement: SettleResponse;
  try {
    settlement = await facilitator.settle(payload, requirement);
  } catch (err) {
    const failure = classifyFacilitatorError(err);
    // A facilitator that judged the settlement and refused it moved nothing.
    return failure.kind === "rejected" ? paymentRequired(pr, failure.reason) : facilitatorUnavailable("settle", failure.reason);
  }
  if (!settlement.success) return paymentRequired(pr, settlement.errorReason ?? "settlement failed");

  // The contract's own event names the pact; it must be the one these terms derive.
  const settledId = (settlement.extensions?.aeacus as { pactId?: string } | undefined)?.pactId;
  if (settledId?.toLowerCase() !== pactId) {
    console.error(JSON.stringify({ level: "error", msg: "settled pact does not match the signed terms", expected: pactId, got: settledId ?? null, tx: settlement.transaction }));
    return facilitatorUnavailable("settle", "settled_pact_mismatch");
  }
  return {
    kind: "paid",
    pactId,
    buyer: terms.buyer,
    settlement,
    headers: { "PAYMENT-RESPONSE": encodePaymentResponseHeader(settlement), "X-Aeacus-Pact": pactId },
  };
}
