/**
 * Aeacus's buyer tools for agent frameworks (ROADMAP K-29). Each adapter wraps the same definitions
 * the MCP server serves (`@aeacus/mcp`), so a tool behaves the same in Claude Desktop, the Vercel AI
 * SDK, LangChain.js and the OpenAI Agents SDK, and a fix lands in all of them at once.
 */
import type { Aeacus } from "@aeacus/agent";
import { tools as mcpTools, type ToolContext, type ToolDefinition } from "@aeacus/mcp";

export type AeacusToolName = "aeacus_find_sellers" | "aeacus_buy" | "aeacus_get_pact" | "aeacus_dispute" | "aeacus_get_certificate";

export interface BuyRequest {
  resourceUrl: string;
  condition: Record<string, unknown>;
  idempotencyKey: string;
  /** Refuse when the seller asks more than this, in USDC. */
  maxPrice?: string;
  /** Refuse unless the seller's payout address is this. */
  seller?: string;
  mode?: "exact-refund" | "escrow";
}

export interface AeacusToolOptions {
  /**
   * Called before every purchase, with what the model asked to buy. Return false to refuse: the tool then
   * answers `{ refused: true, ... }` to the model and spends nothing. The agent's own spending gate still
   * applies after this.
   */
  approveSpend?: (request: BuyRequest) => boolean | Promise<boolean>;
  /** Only these tools. Default: all five. */
  only?: AeacusToolName[];
  /** The verifier `aeacus_buy` insists on; a seller naming another is refused. Default: `VERIFIER_ADDRESS`, when set. */
  verifierAddress?: string;
  /** Reaches sellers. Default: global fetch. */
  fetchImpl?: typeof fetch;
}

export interface PortableTool {
  name: AeacusToolName;
  description: string;
  /** The zod object schema of the tool's input. */
  schema: ToolDefinition["input"];
  /** The MCP behaviour hints: `destructiveHint` marks the one tool that spends money. */
  annotations: ToolDefinition["annotations"];
  run(args: unknown): Promise<unknown>;
}

/** The tools, framework-neutral. Each adapter turns these into its own tool type. */
export function portableTools(agent: Aeacus, options: AeacusToolOptions = {}): PortableTool[] {
  // One context for every tool, so a pact bought in one call can be read or disputed by id in the next.
  const verifierAddress = options.verifierAddress ?? process.env.VERIFIER_ADDRESS;
  const context: ToolContext = { agent, pacts: new Map(), ...(verifierAddress ? { verifierAddress } : {}), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) };
  return mcpTools
    .filter((t) => !options.only || options.only.includes(t.name as AeacusToolName))
    .map((t) => ({
      name: t.name as AeacusToolName,
      description: t.description,
      schema: t.input,
      annotations: t.annotations,
      async run(raw: unknown) {
        const args = t.input.parse(raw ?? {});
        if (t.name === "aeacus_buy" && options.approveSpend) {
          const approved = await options.approveSpend(args as BuyRequest);
          if (!approved) return { refused: true, reason: "the purchase was not approved; nothing was paid" };
        }
        const handler = t.handler as (input: unknown, ctx: ToolContext) => Promise<unknown>;
        return handler(args, context);
      },
    }));
}

/** Tool output as text, for frameworks whose tools return strings. Errors become `{ error }`, never a guess. */
export async function runAsText(tool: PortableTool, args: unknown): Promise<string> {
  try {
    return JSON.stringify(await tool.run(args), null, 2);
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
  }
}
