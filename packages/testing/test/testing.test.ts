/**
 * K-28: @aeacus/testing, used the way a developer would use it. Every test is a whole purchase with real
 * middleware, a real agent, the real facilitator, the real verifier and the real contracts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import express from "express";
import { pact, pactHono, clearTerminalPacts, refundClaimHandlerHono, sellerChain, watchAndSettle, type PactRouteOptions } from "@aeacus/seller";
import { aeacusRefundVaultAbi, erc20Abi } from "@aeacus/contracts-client";
import { privateKeyToAccount } from "viem/accounts";
import { PactState } from "@aeacus/contracts-client";
import { createTestNetwork, type TestNetwork } from "../src/index.ts";

const schema = { kind: "json.schema", schema: { type: "object", required: ["answer"], properties: { answer: { type: "integer" } } } };
const exact: PactRouteOptions<unknown> = { mode: "exact-refund", price: "0.25", asset: "USDC", condition: () => schema, refundWindowSeconds: 3600 };
const escrow = (silence: "refund" | "pay" = "refund"): PactRouteOptions<unknown> => ({
  mode: "escrow",
  price: "1",
  asset: "USDC",
  condition: () => schema,
  refundWindowSeconds: 0,
  silence,
  deadlines: { verdictSeconds: 120, settleSeconds: 600 },
});

async function shop(net: TestNetwork, route: PactRouteOptions<unknown>, body: unknown = { answer: 42 }) {
  const seller = await net.seller();
  const app = new Hono();
  app.use("/answer", pactHono(route, seller.config, seller.facilitator));
  app.post("/answer", (c) => c.json(body as object));
  await net.mount("https://shop.test", app);
  return seller;
}

let net: TestNetwork | undefined;
afterEach(async () => {
  await net?.close();
  net = undefined;
  clearTerminalPacts();
});

describe("exact-refund", () => {
  it("a buyer pays by signature, the seller is paid on-chain, and the verifier signs an ALLOW", async () => {
    net = await createTestNetwork();
    const seller = await shop(net, exact);
    const { agent, address } = await net.agent({ balance: "5" });

    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "one" });

    expect(JSON.parse(new TextDecoder().decode(bought.body))).toEqual({ answer: 42 });
    expect(await net.balance(address)).toBe("4.75");
    expect(await net.balance(seller.address)).toBe("0.25");
    expect(bought.paymentTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect((await net.pact(bought.terms.pactId))?.state).toBe(PactState.Paid);
    expect(await net.verdict(bought)).toMatchObject({ verdict: "ALLOW", amount: "0.25" });
  });

  it("a delivery that misses its condition gets a signed DENY", async () => {
    net = await createTestNetwork();
    await shop(net, exact, { answer: "forty-two" });
    const { agent } = await net.agent();
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "two" });
    expect(await net.verdict(bought)).toMatchObject({ verdict: "DENY", amount: "0" });
  });

  it("a DENY is refunded from the seller's vault float: the agent claims it at the seller's refund URL", async () => {
    net = await createTestNetwork();
    const vault = net.chain.addresses.refundVault;
    const seller = await net.seller({ overrides: { refundUrl: "https://shop.test/refund" } });
    const account = privateKeyToAccount(seller.key);
    const wallet = net.chain.walletFor(account);
    await net.chain.mintUsdc(seller.address, "1");
    for (const [address, abi, functionName, args] of [
      [net.chain.addresses.usdc, erc20Abi, "approve", [vault, 1_000_000n]],
      [vault, aeacusRefundVaultAbi, "deposit", [seller.address, 1_000_000n]],
      [vault, aeacusRefundVaultAbi, "setRefundPolicy", [seller.address, 3600]],
    ] as const) {
      const hash = await wallet.writeContract({ address, abi, functionName, args } as never);
      await net.chain.publicClient.waitForTransactionReceipt({ hash });
    }
    const claim = {
      chainId: net.chain.chainId,
      pactContract: net.chain.addresses.pactContract,
      refundVault: vault,
      sellerAddress: seller.address,
      verifierAddress: net.verifier.address,
      publicClient: net.chain.publicClient,
      chain: sellerChain({ chainId: net.chain.chainId, rpcUrl: "http://127.0.0.1", account, transport: net.chain.transport }),
    };
    const app = new Hono();
    app.use("/answer", pactHono(exact, seller.config, seller.facilitator));
    app.post("/answer", (c) => c.json({ answer: "forty-two" }));
    app.post("/refund", refundClaimHandlerHono(claim));
    await net.mount("https://shop.test", app);

    const { agent, address } = await net.agent({ balance: "5" });
    const offer = await net.offer("https://shop.test/answer");
    expect(offer.requirement.extra).toMatchObject({ aeacus: { refundUrl: "https://shop.test/refund" } });
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "deny-refund" });
    expect(await net.balance(address)).toBe("4.75");

    const evidence = net.putEvidence(bought.body);
    expect(await agent.await(bought, { evidence: [{ ...evidence, mimeType: "application/json" }], timeoutMs: 5_000 })).toBe("refunded");
    expect(await net.balance(address)).toBe("5");

    // A claim without a verifier-signed envelope is refused before anything is read or sent.
    const bogus = await net.fetch("https://shop.test/refund", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ envelope: { not: "an envelope" } }) });
    expect(bogus.status).toBe(400);
    expect(await net.balance(address)).toBe("5");
  });

  it("works with an Express seller too", async () => {
    net = await createTestNetwork();
    const seller = await net.seller();
    const app = express();
    app.post("/answer", pact(exact, seller.config, seller.facilitator), (_req, res) => {
      res.json({ answer: 7 });
    });
    await net.mount("https://express.test", app);
    const { agent } = await net.agent();
    const offer = await net.offer("https://express.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "three" });
    expect(await net.verdict(bought)).toMatchObject({ verdict: "ALLOW" });
  });
});

describe("escrow, on the real pact contract", () => {
  it("holds the cap, records the verifier's ALLOW on-chain, then settles to the seller", async () => {
    net = await createTestNetwork();
    const seller = await shop(net, escrow());
    const { agent, address } = await net.agent({ balance: "3" });
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "four" });

    expect(await net.balance(net.chain.addresses.pactContract)).toBe("1");
    expect(await agent.pact(bought.terms.pactId)).toMatchObject({ found: true, state: "funded", cap: "1", release: { now: false } });

    await net.verdict(bought);
    expect(await agent.pact(bought.terms.pactId)).toMatchObject({ state: "allowed" });
    await net.settle(bought.terms.pactId);
    expect(await net.balance(seller.address)).toBe("1");
    expect(await net.balance(address)).toBe("2");
  });

  it("a DENY is recorded and released to the buyer by the verifier, with nobody else acting", async () => {
    net = await createTestNetwork();
    const seller = await shop(net, escrow(), { answer: "not a number" });
    const { agent, address } = await net.agent({ balance: "3" });
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "deny-auto" });
    expect(await net.balance(address)).toBe("2");

    const out = await net.verdict(bought);
    expect(out.verdict).toBe("DENY");
    expect(out.onChain).toMatchObject({ recorded: expect.stringMatching(/^0x/), released: expect.stringMatching(/^0x/) });
    expect(await agent.pact(bought.terms.pactId)).toMatchObject({ state: "released" });
    expect(await net.balance(address)).toBe("3");
    expect(await net.balance(seller.address)).toBe("0");
  });

  it("the seller's watcher settles every ALLOW on its pacts, so an escrow seller is paid without acting", async () => {
    net = await createTestNetwork();
    const seller = await shop(net, escrow());
    const { agent, address } = await net.agent({ balance: "3" });
    const offer = await net.offer("https://shop.test/answer");
    const watcher = watchAndSettle({
      publicClient: net.chain.publicClient,
      chainId: net.chain.chainId,
      pactContract: net.chain.addresses.pactContract,
      sellerAddress: seller.address,
      facilitator: { facilitatorUrl: net.stack.facilitatorUrl, signer: privateKeyToAccount(seller.key) },
      pollIntervalMs: 60_000,
    });
    try {
      const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "allow-auto" });
      expect(await watcher.tick()).toEqual([]);
      // The agent's own await: evidence → verdict (recorded by the verifier) → polls until terminal.
      const evidence = net.putEvidence(bought.body);
      const waiting = agent.await(bought, { evidence: [{ ...evidence, mimeType: "application/json" }], timeoutMs: 20_000, pollIntervalMs: 100 });
      await new Promise((r) => setTimeout(r, 300));
      const settled = await watcher.tick();
      expect(settled).toMatchObject([{ settled: true, pactId: bought.terms.pactId, amount: "1" }]);
      expect(await waiting).toBe("settled");
      expect(await net.balance(seller.address)).toBe("1");
      expect(await net.balance(address)).toBe("2");
      // A settled pact is not settled twice.
      expect(await watcher.tick()).toEqual([]);
    } finally {
      watcher.stop();
    }
  });

  it("with no verdict by the deadline, anyone can release the cap back to the buyer", async () => {
    net = await createTestNetwork();
    await shop(net, escrow("refund"));
    const { agent, address } = await net.agent({ balance: "3" });
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "five" });

    await expect(net.release(bought.terms.pactId)).rejects.toThrow();
    await net.chain.advance(bought.terms.verdictDeadline! - (await net.chain.now()) + 1);
    expect(await agent.pact(bought.terms.pactId)).toMatchObject({ release: { now: true } });
    await net.release(bought.terms.pactId);
    expect(await net.balance(address)).toBe("3");
  });

  it("refuses a verdict after the verdict deadline, as the contract would", async () => {
    net = await createTestNetwork();
    await shop(net, escrow());
    const { agent } = await net.agent();
    const offer = await net.offer("https://shop.test/answer");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "six" });
    await net.chain.advance(bought.terms.verdictDeadline! - (await net.chain.now()) + 1);
    await expect(net.verdict(bought)).rejects.toThrow(/past its verdict deadline/);
  });
});

describe("failures a developer needs to test", () => {
  it("not enough money: the purchase is refused and nothing moves", async () => {
    net = await createTestNetwork();
    await shop(net, exact);
    const { agent, address } = await net.agent({ balance: "0.1" });
    const offer = await net.offer("https://shop.test/answer");
    await expect(agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "seven" })).rejects.toThrow(/HTTP 402/);
    expect(await net.balance(address)).toBe("0.1");
  });

  it("a facilitator outage during settle answers 502, and moves nothing", async () => {
    net = await createTestNetwork();
    const seller = await shop(net, exact);
    const { agent, address } = await net.agent({ balance: "1" });
    const offer = await net.offer("https://shop.test/answer");
    net.failNext({ kind: "settle-outage" });
    await expect(agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "eight" })).rejects.toThrow(/HTTP 502/);
    expect(await net.balance(address)).toBe("1");
    expect(await net.balance(seller.address)).toBe("0");
  });

  it("a rejected payment answers 402 with the reason", async () => {
    net = await createTestNetwork();
    await shop(net, exact);
    const { agent } = await net.agent();
    const offer = await net.offer("https://shop.test/answer");
    net.failNext({ kind: "reject", reason: "invalid_signature" });
    await expect(agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "nine" })).rejects.toThrow(/HTTP 402/);
  });

  it("keeps everything in the process: an unmounted origin is an error, not a network call", async () => {
    net = await createTestNetwork();
    await expect(net.fetch("https://example.com/")).rejects.toThrow(/nothing is mounted at https:\/\/example.com/);
  });
});
