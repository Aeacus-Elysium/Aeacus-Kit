/**
 * The Vercel AI SDK: `generateText({ model, tools: aeacusTools(agent), ... })`.
 * Returns plain AI SDK tool objects; `ai` itself is not imported.
 */
import type { Aeacus } from "@aeacus/agent";
import { portableTools, type AeacusToolOptions } from "./core.ts";

export interface VercelAiTool {
  description: string;
  inputSchema: unknown;
  execute: (input: unknown) => Promise<unknown>;
}

export function aeacusTools(agent: Aeacus, options: AeacusToolOptions = {}): Record<string, VercelAiTool> {
  return Object.fromEntries(
    portableTools(agent, options).map((t) => [
      t.name,
      {
        description: t.description,
        inputSchema: t.schema,
        // Errors are thrown: the AI SDK turns them into tool-error parts the model can read.
        execute: (input: unknown) => t.run(input),
      },
    ]),
  );
}
