/**
 * K-24: `aeacus demo` against the real demo seller app on a real local chain, through the real `buy()`,
 * the real facilitator and the real contracts. Pinned: it shows the terms, refuses what it should
 * before paying, pays on-chain, and only says the purchase worked when the receipt verifies.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "@aeacus/core";
import { clearTerminalPacts } from "@aeacus/seller";
import { createTestNetwork, type TestNetwork } from "@aeacus/testing";
import { createDemoSeller } from "../../../services/demo-seller/src/app.ts";
import { demo } from "../src/commands/demo.ts";

const URL_ = "https://demo.test/fortune";
let net: TestNetwork;

beforeAll(async () => {
  net = await createTestNetwork();
  const seller = await net.seller();
  await net.mount("https://demo.test", createDemoSeller({ config: seller.config, facilitator: seller.facilitator }));
}, 60_000);
afterAll(async () => {
  await net?.close();
});
afterEach(() => {
  process.exitCode = undefined;
  clearTerminalPacts();
});

/** A funded agent key and the environment the CLI reads. */
async function setup(opts: { tamper?: boolean; balance?: string; env?: Record<string, string> } = {}) {
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;
  await net.chain.mintUsdc(address, opts.balance ?? "1");
  const a = net.chain.addresses;
  const env: NodeJS.ProcessEnv = {
    AEACUS_NETWORK: "local",
    ELYSIUM_RPC_URL: "http://127.0.0.1:8545",
    USDC_ADDRESS: a.usdc,
    PACT_CONTRACT_ADDRESS: a.pactContract,
    FACILITATOR_URL: net.networkConfig.facilitatorUrl,
    AGENT_PRIVATE_KEY: key,
    ...opts.env,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const res = await net.fetch(input, init);
    if (!opts.tamper || res.status !== 200) return res;
    // A body that differs from the one the receipt covers.
    return new Response(JSON.stringify({ fortune: "swapped in transit", servedAt: "2026-12-03T00:00:00.000Z" }), { status: 200, headers: res.headers });
  };
  const out: string[] = [];
  const err: string[] = [];
  return {
    address,
    env,
    out,
    err,
    options: { env, fetchImpl, publicClient: net.chain.publicClient, log: (m: string) => out.push(m), error: (m: string) => err.push(m) },
  };
}

describe("aeacus demo", () => {
  it("buys on-chain, shows the delivery, and verifies the receipt", async () => {
    const t = await setup();
    await demo(["--seller", URL_], t.options);
    expect(t.err).toEqual([]);
    const text = t.out.join("\n");
    expect(text).toContain("Price:      0.01 USDC on eip155:31337");
    expect(text).toContain("Mode:       exact-refund");
    expect(text).toContain("Condition:  json.schema");
    expect(text).toMatch(/Pact:\s+[0-9a-f]{64}/);
    expect(text).toMatch(/Payment tx: 0x[0-9a-f]{64}/);
    expect(text).toContain("✓ Receipt verified");
    expect(await net.balance(t.address)).toBe("0.99");
    expect(process.exitCode).toBeUndefined();
  });

  it("does not claim success when the bytes that arrived are not the ones the seller signed", async () => {
    const t = await setup({ tamper: true });
    await demo(["--seller", URL_], t.options);
    expect(t.out.join("\n")).not.toContain("✓ Receipt verified");
    expect(t.err.join("\n")).toMatch(/receipt covers a body hashing to/);
    expect(process.exitCode).toBe(1);
  });

  it("--dry-run shows the terms and pays nothing, without a key or a network", async () => {
    const t = await setup();
    await demo(["--seller", URL_, "--dry-run"], { ...t.options, env: {} });
    expect(t.out.at(-1)).toBe("Dry run: nothing paid.");
    expect(await net.balance(t.address)).toBe("1");
  });

  it("refuses before paying: over --max", async () => {
    const t = await setup();
    await demo(["--seller", URL_, "--max", "0.005"], t.options);
    expect(t.err.join()).toContain("more than --max 0.005");
    expect(await net.balance(t.address)).toBe("1");
    expect(process.exitCode).toBe(1);
  });

  it("refuses before paying: a seller naming a pact contract other than the configured one", async () => {
    const t = await setup({ env: { PACT_CONTRACT_ADDRESS: "0x000000000000000000000000000000000000dEaD" } });
    await demo(["--seller", URL_], t.options);
    expect(t.err.join()).toMatch(/names pact contract .* you configured 0x000000000000000000000000000000000000dEaD/);
    expect(await net.balance(t.address)).toBe("1");
  });

  it("refuses before paying: a seller on another chain", async () => {
    const t = await setup({ env: { AEACUS_NETWORK: "elysium-testnet" } });
    await demo(["--seller", URL_], t.options);
    expect(t.err.join()).toMatch(/the seller is on eip155:31337, you configured chain 99801/);
    expect(await net.balance(t.address)).toBe("1");
  });

  it("refuses without a key, and refuses Elysium mainnet without AEACUS_CONFIRM_REAL_FUNDS", async () => {
    const noKey = await setup({ env: { AGENT_PRIVATE_KEY: "" } });
    await demo(["--seller", URL_], noKey.options);
    expect(noKey.err.join()).toContain("AGENT_PRIVATE_KEY is not set");
    expect(process.exitCode).toBe(2);

    const mainnet = await setup({ env: { AEACUS_NETWORK: "elysium" } });
    await demo(["--seller", URL_], mainnet.options);
    expect(mainnet.err.join()).toContain('AEACUS_CONFIRM_REAL_FUNDS must be "true"');
    expect(await net.balance(mainnet.address)).toBe("1");
  });

  it("says plainly when the URL is not a pact-protected route, or the options are wrong", async () => {
    const t = await setup();
    await demo(["--seller", "https://demo.test/", "--dry-run"], t.options);
    expect(t.err.join()).toMatch(/answered HTTP 404, not 402 Payment Required/);
    const bad = await setup();
    await demo(["--seller", URL_, "--max", "lots"], bad.options);
    expect(bad.err.join()).toContain("--max must be a USDC amount");
    expect(process.exitCode).toBe(2);
    const none = await setup();
    await demo([], { ...none.options, env: {} });
    expect(none.err.join()).toContain("no seller: pass --seller <url> or set DEMO_SELLER_URL");
  });
});
