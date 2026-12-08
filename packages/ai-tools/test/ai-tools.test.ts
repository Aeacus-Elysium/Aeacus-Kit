/**
 * K-29: the same Aeacus tools in three agent frameworks, each driven through its own tool-calling
 * path, against a seller on a local chain (@aeacus/testing) with the real facilitator, contracts and verifier.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { RunContext } from "@openai/agents";
import { clearTerminalPacts, pactHono, type PactRouteOptions } from "@aeacus/seller";
import { createTestNetwork, type TestNetwork, type TestSeller } from "@aeacus/testing";
import { aeacusTools as vercelTools } from "../src/vercel-ai.ts";
import { aeacusTools as langchainTools } from "../src/langchain.ts";
import { aeacusTools as openaiTools } from "../src/openai-agents.ts";
import { portableTools } from "../src/core.ts";

const condition = { kind: "json.schema", schema: { type: "object", required: ["answer"] } };
const route: PactRouteOptions<unknown> = { mode: "exact-refund", price: "0.25", asset: "USDC", condition: () => condition, refundWindowSeconds: 3600 };

let net: TestNetwork;
let seller: TestSeller;

beforeEach(async () => {
  clearTerminalPacts();
  net = await createTestNetwork();
  seller = await net.seller();
  const app = new Hono();
  app.use("/answer", pactHono(route, seller.config, seller.facilitator));
  app.post("/answer", (c) => c.json({ answer: 42 }));
  await net.mount("https://shop.test", app);
});
afterEach(() => net.close());

/** The tools' options: this network's seller-side fetch and its verifier. */
const opts = () => ({ fetchImpl: net.fetch, verifierAddress: net.verifierAddress });

const buyArgs = (key: string) => ({ resourceUrl: "https://shop.test/answer", condition, idempotencyKey: key, maxPrice: "0.25", seller: seller.address });
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

describe("Vercel AI SDK", () => {
  it("a model's tool call buys, and the next call reads the pact by id", async () => {
    const { agent, address } = await net.agent({ balance: "1" });
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [{ type: "tool-call", toolCallId: "c1", toolName: "aeacus_buy", input: JSON.stringify(buyArgs("ai-1")) }],
          finishReason: { unified: "tool-calls", raw: undefined },
          usage,
          warnings: [],
        },
        { content: [{ type: "text", text: "Bought." }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] },
      ],
    });
    const tools = vercelTools(agent, opts());
    const result = await generateText({ model, tools, prompt: "Buy the answer.", stopWhen: stepCountIs(3) } as unknown as Parameters<typeof generateText>[0]);

    const output = result.steps[0]!.toolResults[0]!.output as { pactId: string; body: string };
    expect(JSON.parse(output.body)).toEqual({ answer: 42 });
    expect(await net.balance(address)).toBe("0.75");
    expect(result.text).toBe("Bought.");

    // The pact is on-chain, and the shared context remembers it was bought here.
    const read = await tools.aeacus_get_pact!.execute({ pactId: output.pactId });
    expect(read).toMatchObject({ found: true, state: "paid", mode: "exact-refund", boughtHere: true });
  });
});

describe("LangChain.js", () => {
  it("each tool is a StructuredTool whose invoke buys and answers JSON text", async () => {
    const { agent, address } = await net.agent({ balance: "1" });
    const tools = langchainTools(agent, opts());
    expect(tools.map((t) => t.name)).toEqual(["aeacus_find_sellers", "aeacus_buy", "aeacus_get_pact", "aeacus_await", "aeacus_release", "aeacus_dispute", "aeacus_get_certificate"]);
    const buy = tools.find((t) => t.name === "aeacus_buy")!;
    const out = JSON.parse((await buy.invoke(buyArgs("lc-1"))) as string) as { pactId: string };
    expect(out.pactId).toMatch(/^[0-9a-f]{64}$/);
    expect(await net.balance(address)).toBe("0.75");
  });

  it("a tool failure is text the model can read, not a crash", async () => {
    const { agent } = await net.agent();
    const dispute = langchainTools(agent, opts()).find((t) => t.name === "aeacus_dispute")!;
    const out = JSON.parse((await dispute.invoke({ pactId: "ab".repeat(32), evidence: [{ uri: "u", sha256: "ab".repeat(32), mimeType: "text/plain" }] })) as string);
    expect(out.error).toContain("nothing was filed");
  });
});

describe("OpenAI Agents SDK", () => {
  it("a function tool invoked with the model's JSON arguments buys", async () => {
    const { agent, address } = await net.agent({ balance: "1" });
    const buy = openaiTools(agent, opts()).find((t) => t.name === "aeacus_buy")!;
    expect(buy.strict).toBe(false);
    const out = JSON.parse((await buy.invoke(new RunContext(), JSON.stringify(buyArgs("oa-1")))) as string) as { pactId: string };
    expect(out.pactId).toMatch(/^[0-9a-f]{64}$/);
    expect(await net.balance(address)).toBe("0.75");
  });
});

describe("approveSpend", () => {
  it("refuses a purchase before anything is paid, in every framework", async () => {
    const { agent, address } = await net.agent({ balance: "1" });
    const seen: string[] = [];
    const approveSpend = (r: { resourceUrl: string }) => {
      seen.push(r.resourceUrl);
      return false;
    };
    const ai = await vercelTools(agent, { ...opts(), approveSpend }).aeacus_buy!.execute(buyArgs("x1"));
    const lc = JSON.parse((await langchainTools(agent, { ...opts(), approveSpend }).find((t) => t.name === "aeacus_buy")!.invoke(buyArgs("x2"))) as string);
    const oa = JSON.parse((await openaiTools(agent, { ...opts(), approveSpend }).find((t) => t.name === "aeacus_buy")!.invoke(new RunContext(), JSON.stringify(buyArgs("x3")))) as string);
    for (const answer of [ai, lc, oa]) expect(answer).toMatchObject({ refused: true });
    expect(seen).toHaveLength(3);
    expect(await net.balance(address)).toBe("1");
    expect(await net.balance(seller.address)).toBe("0");
  });

  it("only the buy tool spends money, and `only` narrows the set", async () => {
    const { agent } = await net.agent();
    const all = portableTools(agent);
    expect(all.filter((t) => t.annotations.destructiveHint).map((t) => t.name)).toEqual(["aeacus_buy"]);
    expect(portableTools(agent, { only: ["aeacus_get_pact"] }).map((t) => t.name)).toEqual(["aeacus_get_pact"]);
  });
});
