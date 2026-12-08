import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Aeacus } from "@aeacus/agent";
import { createServer, tools } from "../src/index.ts";

describe("Aeacus MCP Server", () => {
  const mockAgent: Aeacus = {
    find: vi.fn(async () => [
      {
        resourceUrl: "https://seller.test/translate",
        seller: "0x00000000000000000000000000000000000000b2",
        mode: "exact-refund" as const,
        price: "1.00",
        verifier: "0x00000000000000000000000000000000000000c3",
        refundWindowSeconds: 86_400,
        score: 1.0,
      },
    ]),
    buy: vi.fn(async () => {
      throw new Error("buying is tested against a real network in buy.test.ts");
    }),
    await: vi.fn(async () => "settled" as const),
    pact: vi.fn(async (pactId: string) => ({ found: false as const, pactId, reason: "the pact contract has no pact with this id" })),
    dispute: vi.fn(async () => ({ verdict: "DENY" as const, amount: "0", envelopeRef: "verdict-v1 sha256=" + "dd".repeat(32), milestone: "dispute-1" as const })),
    release: vi.fn(async () => `0x${"aa".repeat(32)}`),
    certificate: vi.fn(async () => ({
      pactId: "01".repeat(32),
      transition: "settled" as const,
      toSeller: "1.00",
      toBuyer: "0",
      leaf: "0a".repeat(32),
      status: "pending" as const,
      receiptAnchor: "0x00000000000000000000000000000000000000d4",
      chainId: 99901,
      txs: [{ stage: "settled", hash: `0x${"ee".repeat(32)}` }],
    })),
  };

  async function createConnectedClient(agent?: Aeacus) {
    const server = createServer({ agent });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    const client = new Client(
      { name: "test-client", version: "1.0.0" },
      { capabilities: {} },
    );

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    return { client, server };
  }

  function getTextContent(res: unknown): { type: string; text: string } {
    const r = res as { content: Array<{ type: string; text: string }> };
    return r.content[0]!;
  }

  it("lists all seven aeacus buyer tools", async () => {
    const { client } = await createConnectedClient(mockAgent);
    const result = await client.listTools();

    expect(result.tools).toHaveLength(7);
    expect(result.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["aeacus_await", "aeacus_release"]));
    const names = result.tools.map((t) => t.name);
    expect(names).toContain("aeacus_find_sellers");
    expect(names).toContain("aeacus_buy");
    expect(names).toContain("aeacus_get_pact");
    expect(names).toContain("aeacus_dispute");
    expect(names).toContain("aeacus_get_certificate");
  });

  // Hosts warn users from these four hints before invoking, and the OpenAI and Anthropic directories
  // reject tools where any of them is missing, so they are asserted on the wire — the payload a host
  // actually reads — not only on the source object.
  const expectedHints = {
    aeacus_find_sellers: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    aeacus_buy: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    aeacus_get_pact: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    aeacus_await: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    aeacus_release: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    aeacus_dispute: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    aeacus_get_certificate: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  };

  it("publishes all four behaviour hints for every tool", async () => {
    const { client } = await createConnectedClient(mockAgent);
    const result = await client.listTools();

    const wire = Object.fromEntries(
      result.tools.map((t) => [
        t.name,
        {
          readOnlyHint: t.annotations?.readOnlyHint,
          destructiveHint: t.annotations?.destructiveHint,
          idempotentHint: t.annotations?.idempotentHint,
          openWorldHint: t.annotations?.openWorldHint,
        },
      ]),
    );
    expect(wire).toEqual(expectedHints);
  });

  it("each tool states exactly four boolean hints, and none claims to be read-only and destructive", () => {
    for (const tool of tools) {
      expect(Object.keys(tool.annotations).sort()).toEqual([
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
        "readOnlyHint",
      ]);
      for (const value of Object.values(tool.annotations)) {
        expect(typeof value).toBe("boolean");
      }
      expect(tool.annotations.readOnlyHint && tool.annotations.destructiveHint).toBe(false);
    }
  });

  it("calls aeacus_find_sellers tool", async () => {
    const { client } = await createConnectedClient(mockAgent);
    const res = await client.callTool({
      name: "aeacus_find_sellers",
      arguments: { query: "translate" },
    });

    expect(res.isError).toBeFalsy();
    const content = getTextContent(res);
    const sellers = JSON.parse(content.text);
    expect(sellers).toHaveLength(1);
    expect(sellers[0].resourceUrl).toBe("https://seller.test/translate");
  });

  it("calls aeacus_get_certificate tool", async () => {
    const { client } = await createConnectedClient(mockAgent);
    const res = await client.callTool({
      name: "aeacus_get_certificate",
      arguments: { pactId: "01".repeat(32) },
    });

    expect(res.isError).toBeFalsy();
    const content = getTextContent(res);
    const parsed = JSON.parse(content.text);
    expect(parsed.pactId).toBe("01".repeat(32));
    expect(parsed.transition).toBe("settled");
  });

  it("returns structured error message when tool fails, not a stack trace", async () => {
    const failingAgent: Aeacus = {
      ...mockAgent,
      find: vi.fn(async () => {
        throw new Error("Custom network connection timeout");
      }),
    };

    const { client } = await createConnectedClient(failingAgent);
    const res = await client.callTool({
      name: "aeacus_find_sellers",
      arguments: { query: "failing_query" },
    });

    expect(res.isError).toBe(true);
    const content = getTextContent(res);
    expect(content.type).toBe("text");
    const parsed = JSON.parse(content.text);
    expect(parsed.error).toBe("Custom network connection timeout");
    expect(content.text).not.toContain("at Module._compile");
  });

  it("returns structured error when calling unknown tool", async () => {
    const { client } = await createConnectedClient(mockAgent);
    const res = await client.callTool({
      name: "non_existent_tool",
      arguments: {},
    });

    expect(res.isError).toBe(true);
    const content = getTextContent(res);
    const parsed = JSON.parse(content.text);
    expect(parsed.error).toContain("Tool not found");
  });
});
