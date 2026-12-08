/** LangChain.js: `aeacusTools(agent)` returns `StructuredTool`s for any LangChain agent. */
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import type { Aeacus } from "@aeacus/agent";
import { portableTools, runAsText, type AeacusToolOptions } from "./core.ts";

export function aeacusTools(agent: Aeacus, options: AeacusToolOptions = {}): StructuredToolInterface[] {
  return portableTools(agent, options).map(
    (t) =>
      tool(async (input: unknown) => runAsText(t, input), {
        name: t.name,
        description: t.description,
        schema: t.schema as never,
      }) as unknown as StructuredToolInterface,
  );
}
