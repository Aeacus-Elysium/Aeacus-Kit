/** examples/agent-node against a real local chain: the real seller middleware, facilitator, contracts and verifier. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { generatePrivateKey, privateKeyToAccount } from "@aeacus/core";
import { clearTerminalPacts, pactHono } from "@aeacus/seller";
import { createTestNetwork, VERIFIER_ORIGIN, type TestNetwork } from "@aeacus/testing";
import { runAgentBuyer } from "../src/index.ts";

const condition = { kind: "document.translation", lang: "es", minPages: 1 };
let net: TestNetwork;

beforeAll(async () => {
  net = await createTestNetwork();
  const seller = await net.seller();
  const app = new Hono();
  app.use("/translate", pactHono({ mode: "exact-refund", price: "0.25", asset: "USDC", condition: () => condition, refundWindowSeconds: 86_400 }, seller.config, seller.facilitator));
  app.post("/translate", (c) => c.json({ text: "Hello world", translated: "Hola mundo", targetLang: "es" }));
  await net.mount("https://seller.test", app);
}, 60_000);
afterAll(async () => {
  clearTerminalPacts();
  await net?.close();
});

async function buyer() {
  const privateKey = generatePrivateKey();
  const address = privateKeyToAccount(privateKey).address;
  await net.chain.mintUsdc(address, "1");
  return { privateKey, address };
}

const base = () => ({
  network: net.networkConfig,
  sellerUrl: "https://seller.test/translate",
  verifierAddress: net.verifierAddress,
  publicClient: net.chain.publicClient,
  fetchImpl: net.fetch,
  env: { VERIFIER_URL: VERIFIER_ORIGIN },
  log: () => {},
});

describe("examples/agent-node", () => {
  it("buys on-chain and verifies the seller's receipt", async () => {
    const { privateKey, address } = await buyer();
    const { pact, receiptVerified } = await runAgentBuyer({ ...base(), privateKey });
    expect(receiptVerified).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(pact.body))).toMatchObject({ translated: "Hola mundo" });
    expect(pact.paymentTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await net.balance(address)).toBe("0.75");
  });

  it("refuses before paying: over MAX_PRICE, or a seller naming a verifier it does not trust", async () => {
    const { privateKey, address } = await buyer();
    await expect(runAgentBuyer({ ...base(), privateKey, maxPrice: "0.1" })).rejects.toThrow(/more than MAX_PRICE 0.1/);
    await expect(runAgentBuyer({ ...base(), privateKey, verifierAddress: "0x00000000000000000000000000000000000000c3" })).rejects.toThrow(/different verifier/);
    expect(await net.balance(address)).toBe("1");
  });

  it("needs its key, seller and verifier configured; nothing has a default", async () => {
    await expect(runAgentBuyer({ ...base(), env: {} })).rejects.toThrow("AGENT_PRIVATE_KEY is not set");
    await expect(runAgentBuyer({ network: net.networkConfig, privateKey: generatePrivateKey(), env: {} })).rejects.toThrow("SELLER_URL is not set");
    await expect(runAgentBuyer({ env: {} })).rejects.toThrow(/AEACUS_NETWORK is not set/);
  });
});
