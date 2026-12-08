import { z } from "zod";
import { readOffer } from "@aeacus/agent";
import { sameAddress, toUnits } from "@aeacus/core";
import type { ToolDefinition } from "../tool.ts";

const usdc = z.string().regex(/^\d+(\.\d{1,6})?$/, "a USDC amount with up to 6 decimals");

const input = z.object({
  resourceUrl: z.string().url(),
  condition: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string().min(1),
  maxPrice: usdc.optional(),
  seller: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "an EVM address").optional(),
  mode: z.enum(["exact-refund", "escrow"]).optional(),
});

export const buyTool: ToolDefinition<typeof input> = {
  name: "aeacus_buy",
  description:
    "Buy from a pact-protected seller under a frozen condition; returns the response and pact ID. Reads the seller's 402 first and " +
    "refuses when it asks more than maxPrice, pays someone other than seller, or names a verifier this server does not trust. " +
    "The agent's budget gate, chain, USDC token and pact contract are checked as well.",
  // `idempotencyKey` stops a retry buying twice — the same key derives the same nonce and the same
  // pact, and the seller's second answer is a 409 that `agent.buy` throws on
  // (packages/agent/src/buy.ts). A repeat call therefore has no further effect but does not return
  // the first result either, so it is not the equivalence the hint promises a host.
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  input,
  inputSchema: {
    type: "object",
    properties: {
      resourceUrl: { type: "string", description: "The seller URL to invoke" },
      condition: { type: "object", description: "The condition the delivery must meet; must equal the seller's" },
      idempotencyKey: { type: "string", description: "The same key never pays twice" },
      maxPrice: { type: "string", description: "Refuse to pay more than this, in USDC" },
      seller: { type: "string", description: "Refuse unless the seller's payout address is this (0x…)" },
      mode: { type: "string", enum: ["exact-refund", "escrow"], description: "Which mode to buy when the seller offers both" },
    },
    required: ["resourceUrl", "condition", "idempotencyKey"],
  },
  handler: async (args, context) => {
    if (!context?.agent) {
      throw new Error("Aeacus agent runtime is not initialized");
    }
    const offer = await readOffer(args.resourceUrl, { ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}), ...(args.mode ? { mode: args.mode } : {}) });
    if (args.maxPrice !== undefined && BigInt(offer.requirement.amount) > toUnits(args.maxPrice)) {
      throw new Error(`the seller asks ${offer.listing.price} USDC, more than maxPrice ${args.maxPrice}`);
    }
    if (args.seller && !sameAddress(offer.listing.seller, args.seller)) {
      throw new Error(`the seller's 402 pays ${offer.listing.seller}, not ${args.seller}`);
    }
    // With a trusted verifier configured, `buy` refuses a 402 that names any other.
    const listing = context.verifierAddress ? { ...offer.listing, verifier: context.verifierAddress } : offer.listing;
    const pact = await context.agent.buy(listing, {
      condition: args.condition,
      idempotencyKey: args.idempotencyKey,
      ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
    });
    context.pacts?.set(pact.terms.pactId.toLowerCase(), {
      terms: pact.terms,
      ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}),
      ...(pact.paymentTx ? { paymentTx: pact.paymentTx } : {}),
    });
    return {
      pactId: pact.terms.pactId,
      terms: pact.terms,
      deliveryReceipt: pact.deliveryReceipt,
      paymentTx: pact.paymentTx,
      body: Buffer.from(pact.body).toString("utf8"),
    };
  },
};
