/**
 * The seller side of a pay-per-minute session. `POST /session` is a metered escrow pact: the buyer locks a
 * cap and names a meter key. While the session runs the buyer sends cumulative usage vouchers signed by
 * that key; `POST /meter/stop` closes the meter on-chain with the latest one, which pays the seller
 * `minutes × unitPrice` and returns the rest of the cap to the buyer.
 */
import { Hono } from "hono";
import type { FacilitatorClient } from "@x402/core/server";
import type { PublicClient } from "viem";
import { privateKeyToAccount, sameAddress, type Deployment } from "@aeacus/core";
import { PactState, readPact } from "@aeacus/contracts-client";
import { createMeterHook, pactHono, resolveSellerConfig, type MeterHook, type ResolvedSellerConfig, type SellerConfig } from "@aeacus/seller";

export interface MeteredServerOptions {
  config: Partial<SellerConfig> | ResolvedSellerConfig;
  facilitator?: FacilitatorClient;
  /** The seller's payout key: it signs the close authorization the facilitator submits. */
  sellerKey: `0x${string}`;
  publicClient: PublicClient;
  /** USDC per minute, and the most a session may cost. */
  unitPrice: string;
  cap: string;
  /** Unix seconds; the close authorization is valid for 10 minutes from this. Default: wall clock. */
  now?: () => number;
}

export interface MeteredServer {
  app: Hono;
  meterHook: MeterHook;
}

export function createMeteredServer(options: MeteredServerOptions): MeteredServer {
  const config = resolveSellerConfig(options.config);
  const deployment: Deployment = { chainId: config.chainId, pactContract: config.pactContract };
  const meterHook = createMeterHook({
    deployment,
    facilitator: { facilitatorUrl: config.facilitatorUrl, network: config.caip2, ...(config.facilitatorApiKey ? { apiKey: config.facilitatorApiKey } : {}), signer: privateKeyToAccount(options.sellerKey) },
    ...(options.now ? { now: options.now } : {}),
  });
  const app = new Hono();

  app.use(
    "/session",
    pactHono(
      {
        mode: "escrow",
        price: options.cap,
        asset: "USDC",
        condition: () => ({ kind: "meter.minutes" }),
        refundWindowSeconds: 0,
        silence: "refund",
        deadlines: { verdictSeconds: 3600, settleSeconds: 7200 },
        meter: { unit: "minute", unitPrice: options.unitPrice },
      },
      config,
      options.facilitator,
    ),
  );
  app.post("/session", (c) => c.json({ session: "open", unit: "minute", unitPrice: options.unitPrice, cap: options.cap }));

  /** The meter key is read from the pact on chain, never from the request. */
  const meteredPact = async (pactId: string) => {
    if (!/^[0-9a-f]{64}$/.test(pactId)) throw new Error("pactId must be 64 lower-case hex characters");
    const p = await readPact(options.publicClient, config.pactContract, pactId);
    if (!p || !sameAddress(p.seller, config.sellerAddress)) throw new Error(`no pact ${pactId} with this seller`);
    if (p.state !== PactState.Funded) throw new Error(`pact ${pactId} is not open`);
    return p;
  };

  app.post("/meter/voucher", async (c) => {
    const { pactId, units, signature } = (await c.req.json().catch(() => ({}))) as { pactId?: string; units?: number; signature?: string };
    try {
      const p = await meteredPact(String(pactId));
      const stored = await meterHook.onUsageVoucher(String(pactId), { units: Number(units), signature: String(signature) }, p.meterKey);
      return c.json({ ok: true, units: stored.units });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/meter/stop", async (c) => {
    const { pactId } = (await c.req.json().catch(() => ({}))) as { pactId?: string };
    try {
      await meteredPact(String(pactId));
      const result = await meterHook.closeMeter(String(pactId));
      return c.json(result, result.closed ? 200 : 502);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  return { app, meterHook };
}
