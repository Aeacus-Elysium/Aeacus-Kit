/**
 * The Aeacus x402 facilitator for Elysium: `GET /supported`, `POST /verify`, `POST /settle` for the `pact` and
 * `pact-exact` schemes, and `POST /pact/submit`, which relays the pact contract calls that need no one's
 * trust (verdicts, signed settles and meter closes, releases) and pays their gas.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { caip2, SCHEMES, VerdictAttestationSchema, Hex64, HexSignature } from "@aeacus/core";
import { aeacusPactAbi, revertErrorName } from "@aeacus/contracts-client";
import { pactCallFor, type PactSubmitRequest } from "@aeacus/contracts-client/submit";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { Hono, type Context } from "hono";
import { createPublicClient, createWalletClient, formatEther, http, type Hex, type PublicClient, type Transport } from "viem";
import { z } from "zod";
import { defineEvmChain } from "@aeacus/contracts-client";
import type { FacilitatorConfig } from "./config.ts";
import { RECEIPT_TIMEOUT_MS, settlePayment, TX_GAS_LIMIT, verifyPayment, type FacilitatorContext } from "./payments.ts";

const PaymentBody = z.object({
  x402Version: z.number().int(),
  paymentPayload: z.object({ x402Version: z.number().int(), payload: z.record(z.string(), z.unknown()), accepted: z.unknown().optional() }).passthrough(),
  paymentRequirements: z
    .object({
      scheme: z.string(),
      network: z.string(),
      asset: z.string(),
      amount: z.string(),
      payTo: z.string(),
      maxTimeoutSeconds: z.number(),
      extra: z.record(z.string(), z.unknown()),
    })
    .passthrough(),
});


const SubmitBody = z.discriminatedUnion("function", [
  z.object({ network: z.string(), function: z.literal("recordVerdict"), pactId: Hex64, attestation: VerdictAttestationSchema, signature: HexSignature }),
  z.object({ network: z.string(), function: z.literal("settleBySig"), pactId: Hex64, actual: z.string().regex(/^\d+$/), deadline: z.number().int(), signature: HexSignature }),
  z.object({
    network: z.string(),
    function: z.literal("closeMeterBySig"),
    pactId: Hex64,
    units: z.number().int().nonnegative().max(4_294_967_295),
    voucherSignature: HexSignature,
    deadline: z.number().int(),
    signature: HexSignature,
  }),
  z.object({ network: z.string(), function: z.literal("release"), pactId: Hex64 }),
]);


export interface FacilitatorAppOptions {
  config: FacilitatorConfig;
  /** Talks to the chain through this instead of `http(config.rpcUrl)`: an in-process devchain, a fallback transport. */
  transport?: Transport;
}

function serialize(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

export function createFacilitatorContext(options: FacilitatorAppOptions): FacilitatorContext {
  const { config } = options;
  const chain = defineEvmChain(config.chainId, config.rpcUrl);
  const transport = options.transport ?? http(config.rpcUrl);
  const publicClient = createPublicClient({ chain, transport });
  const wallet = createWalletClient({ chain, transport, account: config.relayer });
  return { config, publicClient: publicClient as PublicClient, wallet, send: serialize() };
}

export function createFacilitatorApp(options: FacilitatorAppOptions): Hono {
  const ctx = createFacilitatorContext(options);
  const { config } = ctx;
  const network = caip2(config.chainId);
  const app = new Hono();

  const authorized = (c: Context): boolean => {
    if (config.apiKeys.length === 0) return true;
    const header = c.req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const given = createHash("sha256").update(token).digest();
    return config.apiKeys.some((k) => timingSafeEqual(createHash("sha256").update(k).digest(), given));
  };

  // Per caller (API key, or "open"), and counted only for well-formed requests, so garbage from one caller
  // cannot use up the budget that verdicts near their deadline need.
  const windows = new Map<string, { start: number; count: number }>();
  const allowSubmit = (caller: string): boolean => {
    const now = Date.now();
    const w = windows.get(caller);
    if (!w || now - w.start >= 60_000) {
      windows.set(caller, { start: now, count: 1 });
      return true;
    }
    w.count += 1;
    return w.count <= config.submitsPerMinute;
  };
  const callerOf = (c: Context): string => {
    const header = c.req.header("authorization") ?? "";
    return header.startsWith("Bearer ") ? createHash("sha256").update(header.slice(7).trim()).digest("hex") : "open";
  };
  /** Calls that reverted on-chain: never relayed again, so one bad request cannot make the relayer pay twice. */
  const reverted = new Set<string>();

  app.get("/health", async (c) => {
    const balance = await ctx.publicClient.getBalance({ address: config.relayer.address }).catch(() => null);
    return c.json({
      ok: balance !== null && balance > 0n,
      network,
      pactContract: config.pactContract,
      relayer: config.relayer.address,
      relayerBalance: balance === null ? null : formatEther(balance),
    });
  });

  app.get("/supported", (c) =>
    c.json({
      kinds: [
        { x402Version: 2, scheme: SCHEMES.escrow, network, extra: { pactContract: config.pactContract, permit2: config.permit2 } },
        { x402Version: 2, scheme: SCHEMES["exact-refund"], network, extra: { pactContract: config.pactContract, permit2: config.permit2 } },
      ],
      extensions: [],
      signers: { "eip155:*": [config.relayer.address] },
    }),
  );

  const payment = (kind: "verify" | "settle") => async (c: Context) => {
    if (!authorized(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = PaymentBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return kind === "verify"
        ? c.json({ isValid: false, invalidReason: "invalid_request" }, 400)
        : c.json({ success: false, errorReason: "invalid_request", transaction: "", network }, 400);
    }
    const payload = parsed.data.paymentPayload as unknown as PaymentPayload;
    const req = parsed.data.paymentRequirements as unknown as PaymentRequirements;
    try {
      if (kind === "verify") {
        const out = await verifyPayment(ctx, payload, req);
        return c.json(out);
      }
      const out = await settlePayment(ctx, payload, req);
      return c.json(out);
    } catch (err) {
      console.error(JSON.stringify({ level: "error", msg: `${kind} failed`, error: err instanceof Error ? err.message : String(err) }));
      return c.json(kind === "verify" ? { isValid: false, invalidReason: "facilitator_error" } : { success: false, errorReason: "facilitator_error", transaction: "", network }, 500);
    }
  };
  app.post("/verify", payment("verify"));
  app.post("/settle", payment("settle"));

  app.post("/pact/submit", async (c) => {
    if (!authorized(c)) return c.json({ success: false, errorReason: "unauthorized" }, 401);
    const parsed = SubmitBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ success: false, errorReason: `invalid_request: ${parsed.error.issues[0]?.message ?? ""}` }, 400);
    if (parsed.data.network !== network) return c.json({ success: false, errorReason: "unsupported_network" }, 400);
    if (!allowSubmit(callerOf(c))) return c.json({ success: false, errorReason: "rate_limited" }, 429);
    const { network: _n, ...req } = parsed.data;
    const callKey = `${req.function}:${req.pactId.toLowerCase()}`;
    if (reverted.has(callKey)) return c.json({ success: false, errorReason: "reverted_before" }, 409);
    let call;
    try {
      call = pactCallFor(req as PactSubmitRequest);
    } catch (err) {
      return c.json({ success: false, errorReason: err instanceof Error ? err.message : "invalid_request" }, 400);
    }
    try {
      const receipt = await ctx.send(async () => {
        // Simulate first: a call that would revert is refused without spending gas.
        const { request } = await ctx.publicClient.simulateContract({
          address: config.pactContract as Hex,
          abi: aeacusPactAbi,
          account: ctx.wallet.account,
          ...call,
        } as never);
        const hash = await ctx.wallet.writeContract({ ...(request as object), gas: TX_GAS_LIMIT } as never);
        return ctx.publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      });
      if (receipt.status !== "success") reverted.add(callKey);
      if (receipt.status !== "success") return c.json({ success: false, errorReason: "transaction_reverted", transaction: receipt.transactionHash }, 400);
      return c.json({ success: true, transaction: receipt.transactionHash, function: req.function });
    } catch (err) {
      const name = revertErrorName(err);
      return c.json({ success: false, errorReason: name ? `reverted: ${name}` : "submission_failed" }, name ? 400 : 502);
    }
  });

  return app;
}
