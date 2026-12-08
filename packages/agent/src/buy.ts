/**
 * Buy over x402 (ROADMAP K-08, K-09): request → 402 → check the seller's terms → pay → retry → response
 * body + delivery receipt + the settled payment's transaction.
 */
import { aeacusTermsOf, conditionHash, nonceFromIdempotencyKey, pactId, sameAddress, SCHEMES, toUnits, type PactTerms, type SignedPayment } from "@aeacus/core";
import type { RankedListing } from "@aeacus/adapters";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import type { AeacusConfig } from "./client.ts";
import { x402Payment } from "./x402.ts";

export interface BuyOptions {
  /** Frozen before payment; its hash goes into the pact. The seller must ask for exactly this. */
  condition: Record<string, unknown>;
  /** Same key on retry → same nonce → same pact (no duplicates). */
  idempotencyKey: string;
  request?: { method?: string; headers?: Record<string, string>; body?: string };
  /** Metered offers: the address of the key that will sign usage vouchers (see `startMeterLoop`). */
  meterKey?: string;
  fetchImpl?: typeof fetch;
}

export interface Pact {
  terms: PactTerms;
  /** Paid response body. */
  body: Uint8Array;
  /** Raw X-Aeacus-Delivery header. */
  deliveryReceipt?: string;
  /** Hash of the transaction that moved the payment, from the seller's `PAYMENT-RESPONSE`. */
  paymentTx?: string;
}

/** What a payment provider is asked to pay. */
export interface PaymentRequest {
  mode: "exact-refund" | "escrow";
  pactId: string;
  buyer: string;
  seller: string;
  /** Decimal USDC. */
  amount: string;
  nonce: bigint;
  idempotencyKey: string;
  conditionHash: string;
  meterKey?: string;
  /** The seller's 402, and the one requirement the agent chose to pay. */
  paymentRequired: PaymentRequired;
  requirement: PaymentRequirements;
}

/** Builds the x402 payment headers. The default is `x402Payment` with the agent's wallet. */
export interface PaymentProvider {
  pay(request: PaymentRequest): Promise<{ headers: Record<string, string>; signed?: SignedPayment }>;
}

export async function buy(config: AeacusConfig, listing: RankedListing, options: BuyOptions): Promise<Pact> {
  if (listing.mode !== "exact-refund" && listing.mode !== "escrow") {
    throw new Error(`Unsupported mode: ${(listing as { mode: string }).mode}`);
  }
  const buyer = config.wallet.address();
  const gateRes = await config.adapters.gate.approveBudget({ agent: buyer, amount: listing.price, asset: "USDC" });
  if (!gateRes.approved) throw new Error(`Budget approval rejected by gate${gateRes.reason ? `: ${gateRes.reason}` : ""}`);

  const condHash = conditionHash(options.condition);
  const nonce = nonceFromIdempotencyKey(options.idempotencyKey);
  const seller = listing.seller;
  const doFetch = options.fetchImpl ?? config.fetchImpl ?? globalThis.fetch;
  const send = (extra: Record<string, string>) =>
    doFetch(listing.resourceUrl, {
      method: options.request?.method ?? "POST",
      headers: { ...options.request?.headers, ...extra },
      ...(options.request?.body !== undefined ? { body: options.request.body } : {}),
    });

  // 1. Ask, and expect the seller's 402.
  const first = await send({});
  if (first.status !== 402) throw new Error(`expected 402 Payment Required, got HTTP ${first.status}`);
  const http = new x402HTTPClient(new x402Client());
  const paymentRequired = http.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json().catch(() => undefined));

  // 2. Pay only for what was agreed: the right scheme, chain, token, contract, seller, price and condition.
  const scheme = SCHEMES[listing.mode];
  const requirement = paymentRequired.accepts.find((r) => r.scheme === scheme);
  if (!requirement) throw new Error(`seller does not accept the ${scheme} scheme`);
  const terms = aeacusTermsOf(requirement);
  const net = config.network;
  if (terms.chainId !== net.chainId) throw new Error(`402 is for chain ${terms.chainId}, the agent is configured for ${net.chainId}`);
  if (!sameAddress(requirement.asset, net.usdc)) throw new Error("402 asks for a different token than the configured USDC");
  if (!sameAddress(terms.pactContract, net.pactContract)) throw new Error("402 names a different pact contract than the configured one");
  if (!sameAddress(requirement.payTo, seller)) throw new Error("402 names a different payee than the listing");
  if (BigInt(requirement.amount) > toUnits(listing.price)) throw new Error("402 asks for more than the listing price");
  if (listing.verifier && !sameAddress(terms.verifier, listing.verifier)) throw new Error("402 names a different verifier than the listing");
  if (conditionHash(terms.condition) !== condHash) throw new Error("402 names a different condition than the buyer froze");
  if (terms.meter && !options.meterKey) throw new Error("this offer is metered: pass meterKey (the address that will sign usage vouchers)");

  const pId = pactId({ chainId: net.chainId, pactContract: net.pactContract, buyer, seller, nonce, conditionHash: condHash });
  const payment = config.payment ?? x402Payment({ wallet: config.wallet, network: net, ...(config.publicClient ? { publicClient: config.publicClient } : {}) });
  const { headers, signed } = await payment.pay({
    mode: listing.mode,
    pactId: pId,
    buyer,
    seller,
    amount: listing.price,
    nonce,
    idempotencyKey: options.idempotencyKey,
    conditionHash: condHash,
    ...(options.meterKey ? { meterKey: options.meterKey } : {}),
    paymentRequired,
    requirement,
  });

  // 3. Retry with the payment.
  const res = await send(headers);
  if (res.status === 409) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error ?? `Pact ${pId} was already served.`);
  }
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`Buy failed with HTTP ${res.status}${errBody.error ? `: ${errBody.error}` : ""}`);
  }
  const served = res.headers.get("x-aeacus-pact");
  if (served && served.toLowerCase() !== pId) throw new Error(`seller served pact ${served}, but this payment is pact ${pId}`);

  const settlement = (() => {
    try {
      return http.getPaymentSettleResponse((name) => res.headers.get(name));
    } catch {
      return undefined;
    }
  })();
  const paymentTx = settlement?.success && /^0x[0-9a-fA-F]{64}$/.test(settlement.transaction) ? settlement.transaction : undefined;
  const params = signed?.params as { verdictDeadline?: bigint; settleDeadline?: bigint } | undefined;

  const pactTerms: PactTerms = {
    pactId: pId,
    mode: listing.mode,
    chainId: net.chainId,
    pactContract: net.pactContract,
    buyer,
    seller,
    resourceUrl: listing.resourceUrl,
    cap: listing.price,
    nonce: nonce.toString(),
    conditionHash: condHash,
    condition: options.condition,
    verifier: terms.verifier,
    deliveryKey: terms.deliveryKey,
    metered: Boolean(terms.meter),
    ...(terms.verify ? { verify: terms.verify } : {}),
    ...(terms.silence ? { silence: terms.silence } : {}),
    ...(params?.verdictDeadline !== undefined ? { verdictDeadline: Number(params.verdictDeadline) } : {}),
    ...(params?.settleDeadline !== undefined ? { settleDeadline: Number(params.settleDeadline) } : {}),
    refundWindowSeconds: terms.refundWindowSeconds,
    ...(terms.refundUrl ? { refundUrl: terms.refundUrl } : {}),
  };

  return {
    terms: pactTerms,
    body: new Uint8Array(await res.arrayBuffer()),
    deliveryReceipt: res.headers.get("x-aeacus-delivery") ?? undefined,
    ...(paymentTx ? { paymentTx } : {}),
  };
}
