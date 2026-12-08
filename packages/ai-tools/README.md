# @aeacus/ai-tools

Aeacus's five buyer tools for the agent framework you already use. They are the same tools the
MCP server (`@aeacus/mcp`) serves, so they behave the same everywhere:

| Tool | Does |
|---|---|
| `aeacus_find_sellers` | Finds sellers for a query. |
| `aeacus_buy` | Buys under a frozen condition. **The only tool that spends money.** |
| `aeacus_get_pact` | Reads a pact: state, amounts, deadlines, and whether `release` would return money now. |
| `aeacus_dispute` | Asks the verifier for a fresh verdict inside the refund window. |
| `aeacus_get_certificate` | Fetches and checks a finished pact's certificate. |

Install the package and the framework you use; the frameworks are optional peer dependencies.

## Vercel AI SDK

```ts
import { generateText } from "ai";
import { aeacusTools } from "@aeacus/ai-tools/vercel-ai";

const result = await generateText({ model, tools: aeacusTools(agent), prompt: "Buy a Spanish translation of …" });
```

## LangChain.js

```ts
import { aeacusTools } from "@aeacus/ai-tools/langchain";

const tools = aeacusTools(agent); // StructuredTool[]; each answers JSON text
```

## OpenAI Agents SDK

```ts
import { Agent } from "@openai/agents";
import { aeacusTools } from "@aeacus/ai-tools/openai-agents";

const shopper = new Agent({ name: "shopper", instructions: "…", tools: aeacusTools(agent) });
```

`agent` is a `Aeacus` from `@aeacus/agent` (`createAeacus(...)`).

## Controlling spend

```ts
aeacusTools(agent, {
  approveSpend: async ({ resourceUrl, maxPrice }) => maxPrice !== undefined && Number(maxPrice) <= 0.5,
  only: ["aeacus_buy", "aeacus_get_pact"],
});
```

`approveSpend` runs before every purchase. When it returns false, the tool answers
`{ "refused": true, … }` to the model and nothing is paid. The agent's own spending gate still applies
after it. `only` limits which tools the model sees.

One call to `aeacusTools` shares one memory across its tools, so a pact bought in one tool call can
be read or disputed by id in the next. Errors reach the model as text (`{ "error": … }`, or an AI SDK tool
error), never as an invented result.

## Testing

`@aeacus/testing` gives you a seller, a funded agent and the real verifier in memory. This package's
own tests drive each framework through it.
