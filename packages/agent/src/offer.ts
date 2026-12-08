/**
 * Reads what a pact-protected route offers, from its 402, before deciding to buy. Nothing here is trusted
 * yet: `buy()` checks the same 402 again against the agent's configuration (chain, USDC, pact contract)
 * and against the listing this returns, so an offer read here cannot widen what the agent pays.
 */
import { aeacusTermsOf, fromUnits, SCHEMES, type AeacusExtra, type Mode } from "@aeacus/core";
import type { RankedListing } from "@aeacus/adapters";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";

export interface SellerOffer {
  requirement: PaymentRequirements;
  terms: AeacusExtra;
  /** A listing for `buy()`: the payee, price, mode, verifier and refund window the 402 states. */
  listing: RankedListing;
  condition: Record<string, unknown>;
}

export interface ReadOfferOptions {
  fetchImpl?: typeof fetch;
  method?: string;
  /** Pick this mode when the route offers both. Default: the first the route lists. */
  mode?: Mode;
  timeoutMs?: number;
}

export async function readOffer(url: string, options: ReadOfferOptions = {}): Promise<SellerOffer> {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(url, { method: options.method ?? "POST", signal: AbortSignal.timeout(options.timeoutMs ?? 20_000) });
  } catch (e) {
    throw new Error(`could not reach ${url}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  if (res.status !== 402) throw new Error(`${url} answered HTTP ${res.status}, not 402 Payment Required; it is not a pact-protected route`);
  const body = await res.json().catch(() => undefined);
  let accepts: PaymentRequirements[];
  try {
    accepts = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((n) => res.headers.get(n), body).accepts;
  } catch {
    throw new Error(`${url}'s 402 is not valid x402 v2`);
  }
  const requirement = options.mode ? accepts.find((r) => r.scheme === SCHEMES[options.mode!]) : accepts[0];
  if (!requirement) throw new Error(options.mode ? `${url} does not offer ${options.mode}` : `${url}'s 402 offers no payment scheme`);
  const terms = aeacusTermsOf(requirement);
  return {
    requirement,
    terms,
    condition: terms.condition,
    listing: {
      resourceUrl: url,
      seller: requirement.payTo,
      mode: terms.mode,
      price: fromUnits(BigInt(requirement.amount)),
      verifier: terms.verifier,
      refundWindowSeconds: terms.refundWindowSeconds,
      ...(terms.silence ? { silence: terms.silence } : {}),
      score: 1,
    },
  };
}
