import { z } from "zod";
import type { ToolDefinition } from "../tool.ts";

const input = z.object({ pactId: z.string().regex(/^[0-9a-fA-F]{64}$/, "a pact id is 64 hexadecimal characters") });

export const releaseTool: ToolDefinition<typeof input> = {
  name: "aeacus_release",
  description:
    "Escrow: return a pact's locked USDC to the buyer, once the contract allows it (a recorded DENY, no verdict by the " +
    "verdict deadline under silence: refund, or an ALLOW the seller did not settle in time). Check aeacus_get_pact's " +
    "`release.now` first. It only ever pays the buyer. Returns the transaction hash.",
  // Sends a transaction (through the facilitator) that moves the escrow to the buyer: not read-only. A second call
  // fails because the pact is already released, so it is idempotent in effect. It only ever returns the buyer's own
  // money, so not destructive.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  input,
  inputSchema: {
    type: "object",
    properties: { pactId: { type: "string", description: "Pact ID, 64 hex characters" } },
    required: ["pactId"],
  },
  handler: async (args, context) => {
    if (!context?.agent) throw new Error("Aeacus agent runtime is not initialized");
    const transaction = await context.agent.release(args.pactId.toLowerCase());
    return { pactId: args.pactId.toLowerCase(), released: true, transaction };
  },
};
