/** Shared seller test fixtures: a fake deployment, keys, and real signed payments (no chain needed). */
import { vi } from "vitest";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { ExactPayloadSchema, PactPayloadSchema, pactId, signPayment, SCHEMES } from "@aeacus/core";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { DeliveryLedger } from "../src/challenge.ts";
import { buildPaymentRequired } from "../src/payment-required.ts";
import { resolveSellerConfig, type PactRouteOptions, type SellerConfig } from "../src/pact.ts";

export const CHAIN_ID = 99901;
export const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
export const PACT_CONTRACT = "0x5555555555555555555555555555555555555555";
export const VERIFIER = "0x7777777777777777777777777777777777777777";

export const sellerKey = generatePrivateKey();
export const seller = privateKeyToAccount(sellerKey).address;
export const deliveryKeyHex = generatePrivateKey();
export const deliveryAddress = privateKeyToAccount(deliveryKeyHex).address;
export const buyerKey = generatePrivateKey();
export const buyer = privateKeyToAccount(buyerKey).address;

export function config(overrides: Partial<SellerConfig> = {}, ledger?: DeliveryLedger): SellerConfig {
  return {
    network: "elysium",
    sellerAddress: seller,
    deliveryKey: deliveryKeyHex,
    verifierAddress: VERIFIER,
    verifierUrl: "https://verifier.example",
    usdc: USDC,
    pactContract: PACT_CONTRACT,
    facilitatorUrl: "https://facilitator.example",
    refundVault: "0x9999999999999999999999999999999999999999",
    ...(ledger ? { deliveryLedger: ledger } : {}),
    ...overrides,
  };
}

export const exactRoute: PactRouteOptions<unknown> = { mode: "exact-refund", price: "0.25", asset: "USDC", condition: () => ({ kind: "http.ok" }), refundWindowSeconds: 86_400 };
export const escrowRoute: PactRouteOptions<unknown> = { mode: "escrow", price: "2", asset: "USDC", condition: () => ({ kind: "document.translation", lang: "pt" }), refundWindowSeconds: 0 };

/** A real, correctly signed payment for `route` from `buyerKey`, as the `PAYMENT-SIGNATURE` header value. */
export async function paymentFor(route: PactRouteOptions<unknown> = exactRoute, idempotencyKey = crypto.randomUUID(), key = buyerKey): Promise<{ header: string; pactId: string }> {
  const pr = buildPaymentRequired(route, {}, resolveSellerConfig(config()), "http://localhost/r");
  const requirement = pr.accepts[0]!;
  const signed = await signPayment({ signer: privateKeyToAccount(key), requirement, idempotencyKey, now: Math.floor(Date.now() / 1000), permit2: PERMIT2 });
  const payload: PaymentPayload = { x402Version: 2, accepted: requirement, payload: signed.payload as unknown as Record<string, unknown> };
  return { header: encodePaymentSignatureHeader(payload), pactId: signed.pactId };
}

/** A facilitator that accepts every payment and reports the pact its terms derive, as the real one does. */
export function fakeFacilitator(overrides: Partial<Record<"verify" | "settle", (...args: unknown[]) => Promise<unknown>>> = {}) {
  const idOf = (payload: PaymentPayload) => {
    const exact = payload.accepted.scheme === SCHEMES["exact-refund"];
    const p = (exact ? ExactPayloadSchema : PactPayloadSchema).parse(payload.payload).params;
    return { buyer: p.buyer, id: pactId({ chainId: CHAIN_ID, pactContract: PACT_CONTRACT, buyer: p.buyer, seller: p.seller, nonce: BigInt(p.nonce), conditionHash: p.conditionHash }) };
  };
  return {
    verify: vi.fn(overrides.verify ?? (async (payload: unknown) => ({ isValid: true, payer: idOf(payload as PaymentPayload).buyer }))),
    settle: vi.fn(
      overrides.settle ??
        (async (payload: unknown) => {
          const { buyer: payer, id } = idOf(payload as PaymentPayload);
          return { success: true, transaction: `0x${"ab".repeat(32)}`, network: `eip155:${CHAIN_ID}`, payer, extensions: { aeacus: { pactId: id, timestamp: 1, blockNumber: "1" } } };
        }),
    ),
    getSupported: vi.fn(),
  } as unknown as FacilitatorClient & { settle: ReturnType<typeof vi.fn>; verify: ReturnType<typeof vi.fn> };
}
