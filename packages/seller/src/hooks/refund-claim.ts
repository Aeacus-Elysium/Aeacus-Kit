/**
 * Exact-refund: the seller's refund-claim endpoint.
 *
 * An exact payment has no on-chain verdict, so nothing on-chain tells the seller about a DENY. After a DENY,
 * the buyer's agent POSTs the verifier-signed envelope here, and the seller refunds from its
 * `AeacusRefundVault` float. Anyone may post it: the claim is checked, not trusted.
 *
 * - The envelope must be signed by the verifier this seller names (`VERIFIER_ADDRESS`), and must say DENY.
 * - The pact must be on-chain: an exact payment to this seller, with the condition the envelope judged.
 * - The refund amount is what the pact recorded as paid, never what the request says.
 *
 * The vault pays only the buyer on record, only inside the seller's refund window, and never more in total
 * than the buyer paid. A replayed claim is therefore refused on-chain (`ExceedsPayment`).
 */
import { VerificationEnvelopeSchema, envelopeDigest, recoverDigestSigner } from "@witness/core";
import { PactState, publicClientFor, readPact } from "@aeacus/contracts-client";
import { fromUnits, sameAddress } from "@aeacus/core";
import type { Handler } from "hono";
import type { RequestHandler } from "express";
import type { PublicClient } from "viem";
import type { SellerChain, SubmittedCall } from "../chain.ts";
import { handleRefund, type RefundCall, type RefundResult } from "./refund.ts";

export interface RefundClaimOptions {
  chainId: number;
  pactContract: string;
  refundVault: string;
  /** The seller: the pacts' `seller` and the vault merchant whose float pays. */
  sellerAddress: string;
  /** The only verifier whose DENY this seller honours. */
  verifierAddress: string;
  /** The chain to read pacts from: a viem public client, or `rpcUrl` (default: env `ELYSIUM_RPC_URL`). */
  publicClient?: PublicClient;
  rpcUrl?: string;
  /** Wallet of the merchant or its refunder (see `createRefundSigner`); pays the gas. */
  chain?: SellerChain;
  /** Replaces the chain submission, for tests or custom signing pipelines. */
  submit?: (call: RefundCall) => Promise<SubmittedCall>;
  onRefunded?: (result: RefundResult) => void;
}

export interface RefundClaimResponse {
  status: 200 | 400 | 403 | 404 | 409 | 502;
  body: Record<string, unknown>;
}

const HEX64 = /^(0x)?[0-9a-fA-F]{64}$/;
const strip = (h: string) => h.toLowerCase().replace(/^0x/, "");

/** Pure apart from the chain: what to answer a refund claim with. Shared by both frameworks and their tests. */
export async function processRefundClaim(body: unknown, options: RefundClaimOptions): Promise<RefundClaimResponse> {
  const candidate = body && typeof body === "object" && "envelope" in body ? (body as { envelope: unknown }).envelope : undefined;
  const parsed = VerificationEnvelopeSchema.safeParse(candidate);
  if (!parsed.success) return { status: 400, body: { error: 'expected {"envelope": <the verifier-signed verdict-v1 envelope>}' } };
  const env = parsed.data;
  if (!HEX64.test(env.agreementId)) return { status: 400, body: { error: "envelope.agreementId is not a pact id" } };

  const { signature, ...unsigned } = env;
  const recovered = recoverDigestSigner(envelopeDigest(unsigned), signature);
  if (!recovered || !sameAddress(recovered, env.verifier) || !sameAddress(env.verifier, options.verifierAddress)) {
    return { status: 403, body: { error: "the envelope is not signed by this seller's verifier" } };
  }
  if (env.verdict.decision !== "DENY") return { status: 409, body: { error: `the verdict is ${env.verdict.decision}; only a DENY is refunded` } };

  const pactId = strip(env.agreementId);
  const rpcUrl = options.rpcUrl ?? process.env.ELYSIUM_RPC_URL;
  if (!options.publicClient && !rpcUrl) throw new Error("processRefundClaim needs publicClient or rpcUrl (ELYSIUM_RPC_URL)");
  const client = options.publicClient ?? publicClientFor(options.chainId, rpcUrl!);
  const pact = await readPact(client, options.pactContract, pactId);
  if (!pact) return { status: 404, body: { error: "no such pact on-chain" } };
  if (!sameAddress(pact.seller, options.sellerAddress)) return { status: 403, body: { error: "the pact is not with this seller" } };
  if (pact.state !== PactState.Paid) return { status: 409, body: { error: "the pact is not an exact payment" } };
  if (strip(pact.conditionHash) !== strip(env.conditionHash)) {
    return { status: 409, body: { error: "the envelope judged a different condition from the pact's" } };
  }

  const result = await handleRefund(
    { pactId, buyer: pact.buyer, price: fromUnits(pact.paidToSeller), verdict: "deny" },
    { refundVault: options.refundVault, merchant: options.sellerAddress, ...(options.chain ? { chain: options.chain } : {}), ...(options.submit ? { submit: options.submit } : {}) },
  );
  if (result.refunded) {
    options.onRefunded?.(result);
    return { status: 200, body: { refunded: true, pactId, amount: result.refundAmount, txHash: result.txHash } };
  }
  if (result.error === "AlreadyRefunded" || result.error?.includes("ExceedsPayment")) {
    return { status: 409, body: { refunded: false, pactId, error: "already refunded" } };
  }
  return { status: 502, body: { refunded: false, pactId, error: result.error ?? "the refund did not land" } };
}

/** Express handler for the refund-claim endpoint. Mount it with `express.json()` on a POST route. */
export function refundClaimHandler(options: RefundClaimOptions): RequestHandler {
  return (req, res) => {
    processRefundClaim(req.body, options).then(
      (out) => res.status(out.status).json(out.body),
      () => res.status(502).json({ error: "the refund claim could not be processed" }),
    );
  };
}

/** Hono handler for the refund-claim endpoint. */
export function refundClaimHandlerHono(options: RefundClaimOptions): Handler {
  return async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "the body is not JSON" }, 400);
    }
    try {
      const out = await processRefundClaim(body, options);
      return c.json(out.body, out.status);
    } catch {
      return c.json({ error: "the refund claim could not be processed" }, 502);
    }
  };
}
