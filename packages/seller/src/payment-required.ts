/**
 * Builds an x402 v2 `402 Payment Required` with `accepts[].extra.aeacus` (ARCHITECTURE §8.1).
 *
 * - `exact-refund`: scheme `pact-exact`, paid to the seller through the pact contract, which records it.
 * - `escrow`: scheme `pact`, paid into the pact contract until a verdict or the deadlines decide.
 *
 * Amounts are in USDC base units (6 decimals) and `asset` is the token contract, as x402 requires.
 */
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { AeacusExtraSchema, SCHEMES, toUnits } from "@aeacus/core";
import { type PactRouteOptions, type ResolvedSellerConfig, resolveDeadlines } from "./pact.ts";

export type { PaymentRequired };

export function buildPaymentRequired<Req>(
  options: PactRouteOptions<Req>,
  req: Req,
  cfg: ResolvedSellerConfig,
  resourceUrl: string,
): PaymentRequired {
  const condition = options.condition(req);
  const escrow = options.mode === "escrow";
  if (!escrow && options.meter) throw new Error("metering needs escrow mode");

  const extra = AeacusExtraSchema.parse({
    version: 1,
    mode: options.mode,
    condition,
    deliveryKey: cfg.delivery.address,
    verifier: cfg.verifierAddress,
    verifierUrl: cfg.verifierUrl,
    pactContract: cfg.pactContract,
    chainId: cfg.chainId,
    refundWindowSeconds: options.refundWindowSeconds,
    ...(options.verify ? { verify: options.verify } : {}),
    ...(escrow
      ? {
          silence: options.silence ?? "refund",
          deadlines: resolveDeadlines(options.deadlines, condition.kind as string),
          ...(options.meter ? { meter: options.meter } : {}),
        }
      : {
          ...(cfg.refundVault ? { refundVault: cfg.refundVault } : {}),
          ...(cfg.refundUrl ? { refundUrl: cfg.refundUrl } : {}),
        }),
  });

  const requirement: PaymentRequirements = {
    scheme: SCHEMES[options.mode],
    network: cfg.caip2 as PaymentRequirements["network"],
    asset: cfg.usdc,
    amount: toUnits(options.price).toString(),
    payTo: cfg.sellerAddress,
    maxTimeoutSeconds: cfg.maxTimeoutSeconds,
    extra: { aeacus: extra },
  };

  return {
    x402Version: 2,
    error: "payment required",
    resource: { url: resourceUrl, description: `Aeacus ${escrow ? "escrow" : "exact-refund"} purchase`, mimeType: "" },
    accepts: [requirement],
  };
}
