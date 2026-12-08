/**
 * `aeacus verify | pact | agent-create | agent-topup` against real signatures and a real local chain served
 * over JSON-RPC, so the RPC path the CLI takes in production is the one tested.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signEnvelope, type UnsignedEnvelope } from "@witness/core";
import { clearTerminalPacts, pactHono } from "@aeacus/seller";
import { createTestNetwork, type TestNetwork } from "@aeacus/testing";
import { Hono } from "hono";
import { verify, pact, agentCreate, agentTopup, sellerPublish } from "../src/index.ts";
import { readSellerProfile } from "@aeacus/contracts-client";

let net: TestNetwork;
let rpc: { url: string; close: () => Promise<void> };

beforeAll(async () => {
  net = await createTestNetwork();
  rpc = await net.chain.serve();
}, 60_000);
afterAll(async () => {
  await rpc?.close();
  await net?.close();
});
afterEach(() => {
  process.exitCode = undefined;
  clearTerminalPacts();
});

const chainEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  AEACUS_NETWORK: "local",
  ELYSIUM_RPC_URL: rpc.url,
  USDC_ADDRESS: net.chain.addresses.usdc,
  PACT_CONTRACT_ADDRESS: net.chain.addresses.pactContract,
  ...extra,
});

function capture() {
  const logs: string[] = [];
  const errors: string[] = [];
  return { logs, errors, log: (m: string) => logs.push(m), error: (m: string) => errors.push(m) };
}

describe("verify command", () => {
  const key = generatePrivateKey();
  const verifier = privateKeyToAccount(key).address;
  const unsigned: UnsignedEnvelope = {
    agreementId: "ab".repeat(32),
    milestoneId: "delivery",
    verifier,
    verifierType: "automated_agent",
    criteria: [{ id: "crit_1", verifier: "rules:json.schema@1", result: "PASS", code: "OK", reason: "valid", mandatory: true }],
    evidence: [],
    verdict: { decision: "ALLOW", reasons: ["OK"], policyVersion: "1" },
    timestamp: new Date().toISOString(),
    conditionHash: "0a".repeat(32),
  };
  const signed = signEnvelope(unsigned, key);

  it("verifies a valid envelope offline and names its signer", async () => {
    const c = capture();
    await verify([JSON.stringify(signed)], { ...c, expectVerifier: verifier });
    expect(c.errors).toEqual([]);
    expect(c.logs.join("\n")).toContain("Envelope verified offline");
    expect(c.logs.join("\n")).toContain(verifier);
    expect(c.logs.join("\n")).toContain("ALLOW");
  });

  it("fails on a tampered signature or verdict", async () => {
    const c = capture();
    await verify([JSON.stringify({ ...signed, signature: `0x${"11".repeat(65)}` })], c);
    await verify([JSON.stringify({ ...signed, verdict: { ...signed.verdict, decision: "DENY" } })], c);
    expect(c.errors.filter((e) => e.includes("Verification failed"))).toHaveLength(2);
    expect(process.exitCode).toBe(1);
  });

  it("fails when the envelope is validly signed by a verifier other than the one trusted", async () => {
    const c = capture();
    await verify([JSON.stringify(signed)], { ...c, expectVerifier: privateKeyToAccount(generatePrivateKey()).address });
    expect(c.errors.join()).toContain("not the verifier you trust");
    expect(process.exitCode).toBe(1);
  });

  it("fetches a reference from VERIFIER_URL, and refuses a reference without one", async () => {
    const c = capture();
    const asked: string[] = [];
    await verify(["abc"], { ...c, verifierUrl: "https://verifier.test/", fetchImpl: async (u) => (asked.push(String(u)), new Response(JSON.stringify(signed))) });
    expect(asked).toEqual(["https://verifier.test/v1/envelopes/abc"]);
    expect(c.logs.join()).toContain("Envelope verified offline");

    const saved = process.env.VERIFIER_URL;
    delete process.env.VERIFIER_URL;
    try {
      const none = capture();
      await verify(["abc"], none);
      expect(none.errors.join()).toContain("set VERIFIER_URL");
      expect(process.exitCode).toBe(2);
    } finally {
      if (saved !== undefined) process.env.VERIFIER_URL = saved;
    }
  });

  it("shows usage when no args are given", async () => {
    const c = capture();
    await verify([], c);
    expect(c.errors.some((e) => e.includes("usage: aeacus verify"))).toBe(true);
  });
});

describe("pact command", () => {
  it("reads a paid pact from the chain over RPC", async () => {
    const seller = await net.seller();
    const app = new Hono();
    const schema = { kind: "json.schema", schema: { type: "object" } };
    app.use("/x", pactHono({ mode: "exact-refund", price: "0.5", asset: "USDC", condition: () => schema, refundWindowSeconds: 3600 }, seller.config, seller.facilitator));
    app.post("/x", (c) => c.json({}));
    await net.mount("https://pact.test", app);
    const { agent, address } = await net.agent();
    const offer = await net.offer("https://pact.test/x");
    const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "cli-pact" });

    const c = capture();
    await pact([bought.terms.pactId], { ...c, env: chainEnv() });
    expect(c.errors).toEqual([]);
    const out = c.logs.join("\n");
    expect(out).toContain(`Pact:      ${bought.terms.pactId}`);
    expect(out).toContain("State:     paid (exact-refund)");
    expect(out).toContain(`Buyer:     ${address}`);
    expect(out).toContain("Amount:    0.5 USDC");
  });

  it("says plainly when there is no such pact, and never invents a state", async () => {
    const c = capture();
    await pact(["02".repeat(32)], { ...c, env: chainEnv() });
    expect(c.errors.join()).toContain("has no pact with this id");
    expect(c.logs.join()).not.toContain("State:");
    expect(process.exitCode).toBe(1);
  });

  it("reports an unreachable RPC as a failed read", async () => {
    const c = capture();
    await pact(["03".repeat(32)], { ...c, env: chainEnv({ ELYSIUM_RPC_URL: "http://127.0.0.1:1" }) });
    expect(c.errors.join()).toContain("could not read pact");
    expect(c.logs).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("needs a configured network, and reads mainnet without the spending confirmation", async () => {
    const c = capture();
    await pact(["04".repeat(32)], { ...c, env: {} });
    expect(c.errors.join()).toContain("AEACUS_NETWORK is not set");
    expect(process.exitCode).toBe(2);
    const m = capture();
    await pact(["04".repeat(32)], { ...m, env: chainEnv({ AEACUS_NETWORK: "elysium", ELYSIUM_RPC_URL: "http://127.0.0.1:1" }) });
    expect(m.errors.join()).not.toContain("AEACUS_CONFIRM_REAL_FUNDS");
  });

  it("names the environment in --help and shows usage without an id", async () => {
    const help = capture();
    await pact(["--help"], help);
    expect(help.logs.join()).toContain("PACT_CONTRACT_ADDRESS");
    const none = capture();
    await pact([], none);
    expect(none.errors.some((e) => e.includes("usage: aeacus pact"))).toBe(true);
  });
});

describe("agent-create command", () => {
  it("prints a new address and the key that controls it", async () => {
    const c = capture();
    await agentCreate([], c);
    const address = /Address:\s+(0x[0-9a-fA-F]{40})/.exec(c.logs.join("\n"))![1]!;
    const key = /Private key:\s+(0x[0-9a-f]{64})/.exec(c.logs.join("\n"))![1]! as `0x${string}`;
    expect(privateKeyToAccount(key).address).toBe(address);
    expect(c.logs.join()).toContain("needs no HYPE");
  });

  it("takes no arguments (a sponsor key on the command line would land in shell history)", async () => {
    const c = capture();
    await agentCreate(["--sponsor-secret", "x"], c);
    expect(c.errors.some((e) => e.includes("usage: aeacus agent-create"))).toBe(true);
    expect(process.exitCode).toBe(2);
  });
});

describe("agent-topup command", () => {
  it("sends USDC from the funder to the agent on-chain", async () => {
    const { key, account } = await net.chain.newAccount();
    await net.chain.mintUsdc(account.address, "30");
    const agent = privateKeyToAccount(generatePrivateKey()).address;
    const c = capture();
    await agentTopup([agent, "25.5"], { ...c, env: chainEnv({ FUNDER_PRIVATE_KEY: key }) });
    expect(c.errors).toEqual([]);
    expect(c.logs.join("\n")).toMatch(/Tx:\s+0x[0-9a-f]{64}/);
    expect(await net.balance(agent)).toBe("25.5");
    expect(await net.balance(account.address)).toBe("4.5");
  });

  it("says why a top-up failed when the funder has too little USDC", async () => {
    const { key } = await net.chain.newAccount();
    const c = capture();
    await agentTopup([privateKeyToAccount(generatePrivateKey()).address, "1"], { ...c, env: chainEnv({ FUNDER_PRIVATE_KEY: key }) });
    expect(c.errors.join()).toMatch(/top-up failed: the funder 0x[0-9a-fA-F]{40} holds 0 USDC, less than the 1 to send/);
    expect(process.exitCode).toBe(1);
  });

  it("says when the funder has USDC but no gas", async () => {
    const key = generatePrivateKey();
    await net.chain.mintUsdc(privateKeyToAccount(key).address, "5");
    const c = capture();
    await agentTopup([privateKeyToAccount(generatePrivateKey()).address, "1"], { ...c, env: chainEnv({ FUNDER_PRIVATE_KEY: key }) });
    expect(c.errors.join()).toContain("holds no gas token (HYPE on Elysium)");
    expect(c.errors.join().length).toBeLessThan(200);
  });

  it("refuses bad arguments and missing configuration before touching the chain", async () => {
    const usage = capture();
    await agentTopup(["only_one_arg"], usage);
    expect(usage.errors.some((e) => e.includes("usage: aeacus agent-topup"))).toBe(true);
    const badAddress = capture();
    await agentTopup(["GABC", "1"], badAddress);
    expect(badAddress.errors.join()).toContain("is not an EVM address");
    const badAmount = capture();
    await agentTopup([privateKeyToAccount(generatePrivateKey()).address, "1.0000001"], badAmount);
    expect(badAmount.errors.join()).toContain("is not a USDC amount");
    const noKey = capture();
    await agentTopup([privateKeyToAccount(generatePrivateKey()).address, "1"], { ...noKey, env: chainEnv() });
    expect(noKey.errors.join()).toContain("FUNDER_PRIVATE_KEY is not set");
    const mainnet = capture();
    await agentTopup([privateKeyToAccount(generatePrivateKey()).address, "1"], { ...mainnet, env: chainEnv({ AEACUS_NETWORK: "elysium", FUNDER_PRIVATE_KEY: generatePrivateKey() }) });
    expect(mainnet.errors.join()).toContain("AEACUS_CONFIRM_REAL_FUNDS");
    expect(process.exitCode).toBe(2);
  });
});

describe("CLI executable entrypoint (ROADMAP K-12, #125)", () => {
  const cliBin = path.resolve(__dirname, "../dist/index.js");

  it("prints help message with --help", () => {
    const out = execFileSync(process.execPath, [cliBin, "--help"], { encoding: "utf8" });
    expect(out).toContain("Usage: aeacus <command> [options]");
    expect(out).toContain("agent-create");
    expect(out).toContain("AEACUS_CONFIRM_REAL_FUNDS");
    expect(out).not.toMatch(/stellar|testnet USDC|Studio/i);
  });

  it("prints version with --version", () => {
    const out = execFileSync(process.execPath, [cliBin, "--version"], { encoding: "utf8" });
    expect(out.trim()).toBe("0.3.0");
  });

  it("prints usage error and exits 2 on unknown command", () => {
    try {
      execFileSync(process.execPath, [cliBin, "unknown-cmd"], { encoding: "utf8", stdio: "pipe" });
      expect.unreachable("should fail");
    } catch (err: unknown) {
      const error = err as { status?: number; stderr?: Buffer | string };
      expect(error.status).toBe(2);
      expect(error.stderr?.toString()).toContain("usage: aeacus <verify|envelope|pact|agent-create|agent-topup|seller-publish|demo|canary>");
    }
  });
});

describe("seller-publish command", () => {
  const registryEnv = (extra: Record<string, string>) => chainEnv({ SELLER_REGISTRY_ADDRESS: net.chain.addresses.sellerRegistry, ...extra });

  it("publishes the delivery key and challenge URL from the seller's address, then does nothing when they match", async () => {
    const { key, account } = await net.chain.newAccount();
    const deliveryKey = generatePrivateKey();
    const env = registryEnv({ SELLER_PRIVATE_KEY: key, SELLER_DELIVERY_KEY: deliveryKey });
    const c = capture();
    await sellerPublish(["--challenge-url", "https://shop.example.com/aeacus/challenge"], { ...c, env });
    expect(c.errors).toEqual([]);
    expect(c.logs.join("\n")).toMatch(/Seller profile published/);
    expect(c.logs.filter((l) => /Tx:/.test(l))).toHaveLength(2);
    const profile = await readSellerProfile(net.chain.publicClient, net.chain.addresses.sellerRegistry, account.address);
    expect(profile.deliveryKey).toBe(privateKeyToAccount(deliveryKey).address);
    expect(profile.challengeUrl).toBe("https://shop.example.com/aeacus/challenge");

    const again = capture();
    await sellerPublish(["--challenge-url", "https://shop.example.com/aeacus/challenge"], { ...again, env });
    expect(again.logs.join("\n")).toMatch(/already up to date/);
    expect(again.logs.some((l) => /Tx:/.test(l))).toBe(false);
  });

  it("publishes an explicit delivery address without the delivery key", async () => {
    const { key, account } = await net.chain.newAccount();
    const hot = privateKeyToAccount(generatePrivateKey()).address;
    const c = capture();
    await sellerPublish(["--delivery-address", hot], { ...c, env: registryEnv({ SELLER_PRIVATE_KEY: key }) });
    expect(c.errors).toEqual([]);
    expect((await readSellerProfile(net.chain.publicClient, net.chain.addresses.sellerRegistry, account.address)).deliveryKey).toBe(hot);
  });

  it("refuses a challenge URL the verifier would never call, before sending anything", async () => {
    for (const url of ["http://shop.example.com/c", "https://localhost/c", "https://10.0.0.1/c", "https://user:pw@shop.example.com/c"]) {
      const c = capture();
      await sellerPublish(["--challenge-url", url], { ...c, env: registryEnv({ SELLER_PRIVATE_KEY: generatePrivateKey(), SELLER_DELIVERY_KEY: generatePrivateKey() }) });
      expect(c.errors.join()).toMatch(/--challenge-url/);
      expect(process.exitCode).toBe(2);
      process.exitCode = undefined;
    }
  });

  it("says when the seller has no gas, and when the registry is missing", async () => {
    const c = capture();
    await sellerPublish([], { ...c, env: registryEnv({ SELLER_PRIVATE_KEY: generatePrivateKey(), SELLER_DELIVERY_KEY: generatePrivateKey() }) });
    expect(c.errors.join()).toMatch(/holds no gas token/);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;

    const d = capture();
    await sellerPublish([], { ...d, env: chainEnv({ SELLER_PRIVATE_KEY: generatePrivateKey(), SELLER_DELIVERY_KEY: generatePrivateKey() }) });
    expect(d.errors.join()).toMatch(/SELLER_REGISTRY_ADDRESS is not set/);
    expect(process.exitCode).toBe(2);
  });
});
