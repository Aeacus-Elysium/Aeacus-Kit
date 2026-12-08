/**
 * contracts/scripts/deploy.ts against a local chain served over JSON-RPC: the same code path a mainnet
 * deployment takes. Pinned: it refuses incomplete or unsafe plans, the preflight catches the wrong chain,
 * a missing token and an unfunded deployer before anything is spent, and what it deploys reads back exactly.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, http, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readPactConfig } from "@aeacus/contracts-client";
import { createDevchain, type Devchain } from "@aeacus/testing";
import type { DeployConfigError} from "../contracts/scripts/deploy.ts";
import { deploy, envFor, planFromEnv, preflight, writeDeployment } from "../contracts/scripts/deploy.ts";

let chain: Devchain;
let rpc: { url: string; close: () => Promise<void> };
let client: PublicClient;
let deployerKey: `0x${string}`;
const admin = privateKeyToAccount(generatePrivateKey()).address;
const verifier = privateKeyToAccount(generatePrivateKey()).address;

beforeAll(async () => {
  chain = await createDevchain();
  rpc = await chain.serve();
  client = createPublicClient({ transport: http(rpc.url) }) as PublicClient;
  deployerKey = (await chain.newAccount()).key;
}, 60_000);
afterAll(async () => {
  await rpc?.close();
  await chain?.close();
});

const env = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  AEACUS_NETWORK: "local",
  ELYSIUM_RPC_URL: rpc.url,
  DEPLOYER_PRIVATE_KEY: deployerKey,
  AEACUS_ADMIN: admin,
  VERIFIER_ADDRESS: verifier,
  USDC_ADDRESS: chain.addresses.usdc,
  PERMIT2_ADDRESS: chain.addresses.permit2,
  ...over,
});

describe("planFromEnv", () => {
  it("lists every missing value, and has no default for anything that matters", () => {
    try {
      planFromEnv({});
      expect.unreachable();
    } catch (e) {
      expect((e as DeployConfigError).problems).toEqual([
        "AEACUS_NETWORK is not set",
        "ELYSIUM_RPC_URL is not set",
        "DEPLOYER_PRIVATE_KEY is not set",
        "AEACUS_ADMIN is not set",
        "VERIFIER_ADDRESS is not set",
        "USDC_ADDRESS is not set",
      ]);
    }
  });

  it("refuses mainnet without the confirmation, a zero address, a bad duration, and the deployer as verifier", () => {
    expect(() => planFromEnv(env({ AEACUS_NETWORK: "elysium" }))).toThrow(/AEACUS_CONFIRM_REAL_FUNDS/);
    expect(() => planFromEnv(env({ AEACUS_ADMIN: `0x${"0".repeat(40)}` }))).toThrow(/AEACUS_ADMIN is the zero address/);
    expect(() => planFromEnv(env({ MAX_PACT_DURATION: "60" }))).toThrow(/MAX_PACT_DURATION/);
    expect(() => planFromEnv(env({ VERIFIER_ADDRESS: privateKeyToAccount(deployerKey).address }))).toThrow(/VERIFIER_ADDRESS is the deployer/);
  });
});

describe("preflight", () => {
  it("passes on a sound plan, and warns that an EOA admin is a single key", async () => {
    const report = await preflight(planFromEnv(env()), client);
    expect(report).toMatchObject({ chainId: 31337, adminIsContract: false, usdcSymbol: expect.stringMatching(/USDC/) });
    expect(report.warnings.join()).toContain("is not a contract");
  });

  it("refuses the wrong chain, a token that is not there, and a deployer with no gas", async () => {
    const plan = planFromEnv(env({ USDC_ADDRESS: privateKeyToAccount(generatePrivateKey()).address, DEPLOYER_PRIVATE_KEY: generatePrivateKey() }));
    await expect(preflight({ ...plan, chainId: 99901 }, client)).rejects.toThrow(
      /serves chain 31337, but AEACUS_NETWORK=local is chain 99901[\s\S]*no contract at USDC_ADDRESS[\s\S]*has no gas token/,
    );
  });

  it("refuses an EOA admin on mainnet unless explicitly allowed", async () => {
    const plan = { ...planFromEnv(env()), network: "elysium" as const };
    await expect(preflight(plan, client)).rejects.toThrow(/AEACUS_ALLOW_EOA_ADMIN/);
  });
});

describe("deploy", () => {
  it("deploys, reads every contract back, and writes the deployment and its environment", async () => {
    const plan = planFromEnv(env({ MAX_PACT_DURATION: "604800" }));
    const result = await deploy(plan, { transport: http(rpc.url) });
    expect(result).toMatchObject({ network: "local", chainId: 31337, admin, verifier, maxPactDuration: "604800" });
    const cfg = await readPactConfig(client, result.pactContract);
    expect(cfg).toMatchObject({ verifier, admin, maxPactDuration: 604800n });
    expect(cfg.token.toLowerCase()).toBe(chain.addresses.usdc.toLowerCase());

    const dir = mkdtempSync(join(tmpdir(), "aeacus-deploy-"));
    try {
      const file = writeDeployment(result, dir);
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pactContract: result.pactContract, chainId: 31337 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(envFor(result, rpc.url)).toContain(`PACT_CONTRACT_ADDRESS=${result.pactContract}`);
  });

  it("allows the anchorer when the deployer is the admin", async () => {
    const deployer = privateKeyToAccount(deployerKey).address;
    const anchorer = privateKeyToAccount(generatePrivateKey()).address;
    const result = await deploy(planFromEnv(env({ AEACUS_ADMIN: deployer, RECEIPT_ANCHORER_ADDRESS: anchorer })), { transport: http(rpc.url) });
    const { aeacusReceiptAnchorAbi } = await import("@aeacus/contracts-client");
    expect(await client.readContract({ address: result.receiptAnchor, abi: aeacusReceiptAnchorAbi, functionName: "isAnchorer", args: [anchorer] })).toBe(true);
  });
});
