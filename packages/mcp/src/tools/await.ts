import { z } from "zod";
import type { ToolDefinition } from "../tool.ts";

const evidence = z.object({
  uri: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  mimeType: z.string().min(1),
});

const input = z.object({
  pactId: z.string().regex(/^[0-9a-fA-F]{64}$/, "a pact id is 64 hexadecimal characters"),
  evidence: z.array(evidence).min(1, "the verifier needs the delivery as evidence"),
  timeoutSeconds: z.number().int().positive().max(600).optional(),
});

export const awaitTool: ToolDefinition<typeof input> = {
  name: "aeacus_await",
  description:
    "Get the verifier's verdict on a pact bought through this server, then wait for the money to land. " +
    "Pass the delivery (the paid response body) as evidence the verifier can load from its evidence bucket. " +
    "Escrow: an ALLOW is settled to the seller and a DENY is released back to you. Exact-refund: a DENY is claimed " +
    "from the seller's refund vault. Returns the final state: settled, released, refunded, paid, allowed or denied.",
  // Asks for a signed verdict (once per pact) and may trigger on-chain refunds to the buyer: not read-only,
  // not idempotent (a second call finds the verdict already given), not destructive to the buyer.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  input,
  inputSchema: {
    type: "object",
    properties: {
      pactId: { type: "string", description: "Pact ID, 64 hex characters" },
      evidence: {
        type: "array",
        description: "The delivery, where the verifier can load it",
        items: {
          type: "object",
          properties: { uri: { type: "string" }, sha256: { type: "string" }, mimeType: { type: "string" } },
          required: ["uri", "sha256", "mimeType"],
        },
      },
      timeoutSeconds: { type: "number", description: "How long to wait for a final state (default 60, max 600)" },
    },
    required: ["pactId", "evidence"],
  },
  handler: async (args, context) => {
    if (!context?.agent) throw new Error("Aeacus agent runtime is not initialized");
    const known = context.pacts?.get(args.pactId.toLowerCase());
    if (!known) throw new Error("this server did not buy that pact: use aeacus_dispute with its terms instead");
    const pact = { terms: known.terms, body: new Uint8Array(), ...(known.deliveryReceipt ? { deliveryReceipt: known.deliveryReceipt } : {}) };
    const state = await context.agent.await(pact, { evidence: args.evidence, timeoutMs: (args.timeoutSeconds ?? 60) * 1000, pollIntervalMs: 2000 });
    return { pactId: args.pactId.toLowerCase(), state };
  },
};
