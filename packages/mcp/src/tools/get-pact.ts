import { z } from "zod";
import type { ToolDefinition } from "../tool.ts";

const input = z.object({ pactId: z.string().regex(/^[0-9a-fA-F]{64}$/, "a pact id is 64 hexadecimal characters") });

export const getPactTool: ToolDefinition<typeof input> = {
  name: "aeacus_get_pact",
  description:
    "Read a pact from the chain: its state, amounts, deadlines, and whether `release` would return money now. " +
    "Both modes are recorded by the pact contract; for a pact bought here that the chain does not show, it also returns what this server saw when it bought it.",
  // A chain read: no side effects, same answer for the same block, but it reaches the network.
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  input,
  inputSchema: {
    type: "object",
    properties: {
      pactId: { type: "string", description: "Pact ID, 64 hex characters" },
    },
    required: ["pactId"],
  },
  handler: async (args, context) => {
    if (!context?.agent) throw new Error("Aeacus agent runtime is not initialized");
    const id = args.pactId.toLowerCase();
    // A failed chain read throws: an agent deciding whether its money is gone must not get a guess.
    const status = await context.agent.pact(id);
    const known = context.pacts?.get(id);
    if (known) {
      return {
        ...status,
        ...(status.found ? {} : { mode: known.terms.mode }),
        boughtHere: true,
        paymentTx: known.paymentTx ?? null,
        deliveryReceipt: known.deliveryReceipt ?? null,
      };
    }
    return status;
  },
};
