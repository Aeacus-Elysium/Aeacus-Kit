/**
 * The hosted demo seller (ROADMAP K-24): one paid route a stranger can buy from with `aeacus demo`.
 *
 * Every piece is the real one: the `pact` paywall settles through the facilitator before serving,
 * the answer carries a signed delivery receipt, the condition is one the verifier judges without a
 * model (`json.schema`, V-16), and the seller answers non-delivery challenges (ADR-025). It sells a
 * one-line fortune for 0.01 USDC, exact-refund mode. Run it on `elysium-testnet` or a local devnet to
 * demo for free; on Elysium mainnet the 0.01 is real money.
 */
import { Hono } from "hono";
import type { FacilitatorClient } from "@x402/core/server";
import {
  challengeHandlerHono,
  MemoryDeliveryLedger,
  pactHono,
  resolveSellerConfig,
  SellerConfigError,
  type DeliveryLedger,
  type PactRouteOptions,
  type SellerConfig,
} from "@aeacus/seller";

export const DEMO_PRICE = "0.01";
export const DEMO_PATH = "/fortune";
export const CHALLENGE_PATH = "/aeacus/challenge";

/** What the buyer pays for, frozen in the pact. The verifier checks it without a model. */
export const DEMO_CONDITION = {
  kind: "json.schema",
  schema: {
    type: "object",
    required: ["fortune", "servedAt"],
    additionalProperties: false,
    properties: {
      fortune: { type: "string", minLength: 1, maxLength: 280 },
      servedAt: { type: "string", minLength: 20, maxLength: 40 },
    },
  },
  maxBytes: 1024,
} as const;

const FORTUNES = [
  "A receipt you can verify is worth two you have to trust.",
  "The deadline you set today is the refund you keep tomorrow.",
  "Your next purchase will arrive exactly as described.",
  "Silence is a policy. Choose it before you pay.",
  "Someone will check your work. Make it easy for them.",
  "Every byte you were promised has a hash.",
  "Good sellers sign what they send.",
];

export interface DemoSellerOptions {
  config?: Partial<SellerConfig>;
  facilitator?: FacilitatorClient;
  ledger?: DeliveryLedger;
  /** Chooses the fortune; tests pin it. */
  pick?: () => number;
  now?: () => Date;
}

export function createDemoSeller(options: DemoSellerOptions = {}): Hono {
  const app = new Hono();
  const ledger = options.ledger ?? new MemoryDeliveryLedger();
  const pick = options.pick ?? (() => Math.floor(Math.random() * FORTUNES.length));
  const now = options.now ?? (() => new Date());

  const sellerConfig: Partial<SellerConfig> = { ...options.config, deliveryLedger: ledger };
  let config: ReturnType<typeof resolveSellerConfig> | null = null;
  let problems: string[] = [];
  try {
    config = resolveSellerConfig(sellerConfig);
  } catch (e) {
    problems = e instanceof SellerConfigError ? e.problems : ["the seller configuration could not be read"];
  }

  app.get("/health", (c) => c.json({ ok: config !== null, ...(config ? { seller: config.sellerAddress } : { problems }) }, config ? 200 : 503));

  app.get("/", (c) => {
    // Behind a proxy (Vercel) the request arrives as http; the address people use is https.
    const url = new URL(c.req.url);
    const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim();
    const base = `${proto === "https" || proto === "http" ? proto : url.protocol.replace(":", "")}://${url.host}`;
    return c.json({
      name: "Aeacus demo seller",
      about: `Buy a one-line fortune for ${DEMO_PRICE} USDC through a real pact.`,
      configured: config !== null,
      ...(config ? { network: config.network, seller: config.sellerAddress, chainId: config.chainId, pactContract: config.pactContract, deliveryKey: config.delivery.address } : { problems }),
      paid: { url: `${base}${DEMO_PATH}`, method: "POST", mode: "exact-refund", price: `${DEMO_PRICE} USDC`, condition: DEMO_CONDITION },
      challenge: `${base}${CHALLENGE_PATH}`,
      try: `aeacus demo --seller ${base}${DEMO_PATH}`,
    });
  });

  if (!config) {
    app.all("*", (c) => c.json({ error: "not_configured", problems }, 503));
    return app;
  }

  // A facilitator that refuses or fails is not the seller crashing: say what happened. Nothing was
  // settled when this runs before the handler, so nobody was charged.
  app.onError((err, c) => {
    const reason = (err as { invalidReason?: string }).invalidReason;
    console.error(JSON.stringify({ level: "error", msg: "paid request failed", reason: reason ?? String(err) }));
    return c.json({ error: "payment_not_processed", reason: reason ?? "the facilitator could not be reached" }, 502);
  });

  const route: PactRouteOptions<unknown> = {
    mode: "exact-refund",
    price: DEMO_PRICE,
    asset: "USDC",
    condition: () => ({ ...DEMO_CONDITION }),
    refundWindowSeconds: 86_400,
  };
  const paywall = pactHono(route, sellerConfig, options.facilitator);
  app.use(DEMO_PATH, paywall);
  app.on(["GET", "POST"], DEMO_PATH, (c) => c.json({ fortune: FORTUNES[pick() % FORTUNES.length]!, servedAt: now().toISOString() }));
  app.post(CHALLENGE_PATH, challengeHandlerHono(ledger));
  return app;
}
