/** Hono middleware (v1): the same paywall as `pact()` for Express. ROADMAP P7-07. */
import type { Context, MiddlewareHandler, Next } from "hono";
import type { FacilitatorClient } from "@x402/core/server";
import { DELIVERY_HEADER, signDelivery } from "./delivery.ts";
import { recordDelivery } from "./challenge.ts";
import { type PactRouteOptions, type SellerConfig, type ResolvedSellerConfig, resolveSellerConfig } from "./pact.ts";
import { isPactTerminal, markPactTerminal } from "./express.ts";
import { facilitatorFor, processPayment } from "./paywall.ts";

export function pactHono(
  options: PactRouteOptions<Context["req"]>,
  config?: Partial<SellerConfig> | ResolvedSellerConfig,
  facilitator?: FacilitatorClient,
): MiddlewareHandler {
  const cfg = resolveSellerConfig(config);
  if (options.mode === "exact-refund" && !cfg.refundVault) {
    throw new Error("an exact-refund route needs REFUND_VAULT_ADDRESS: without a refund vault a DENY could not be refunded");
  }
  const fac = facilitator ?? facilitatorFor(cfg);

  return async (c: Context, next: Next): Promise<Response | void> => {
    const outcome = await processPayment(
      options,
      c.req,
      { url: c.req.url, header: (n) => c.req.header(n) },
      cfg,
      fac,
      isPactTerminal,
    );
    if (outcome.kind === "respond") {
      return c.json(outcome.body as object, outcome.status, outcome.headers);
    }

    await next();
    for (const [name, value] of Object.entries(outcome.headers)) c.res.headers.set(name, value);
    if (c.res.status >= 200 && c.res.status < 300) {
      const body = new Uint8Array(await c.res.clone().arrayBuffer());
      const receipt = signDelivery(cfg, outcome.pactId, body, cfg.delivery);
      c.res.headers.set(DELIVERY_HEADER, receipt);
      markPactTerminal(outcome.pactId);
      await recordDelivery(cfg.deliveryLedger, outcome.pactId, c.res.status, receipt);
    } else {
      // Paid, and answered with a failure: the one fact that lets the seller admit non-delivery (ADR-025).
      await recordDelivery(cfg.deliveryLedger, outcome.pactId, c.res.status, null);
    }
  };
}
