/**
 * Every scenario in e2e/src/scenarios.ts against a real deployment: Elysium testnet, or Elysium mainnet
 * with AEACUS_CONFIRM_REAL_FUNDS=true (a run moves about 0.5 USDC between your own buyer and seller and
 * spends a little HYPE on the seller's own transactions; refunds and releases return the rest).
 *
 *   pnpm e2e:elysium   with the environment below; skipped when E2E_BUYER_PRIVATE_KEY is not set
 *
 *   AEACUS_NETWORK, ELYSIUM_RPC_URL, USDC_ADDRESS, PACT_CONTRACT_ADDRESS, REFUND_VAULT_ADDRESS,
 *   RECEIPT_ANCHOR_ADDRESS, SELLER_REGISTRY_ADDRESS, FACILITATOR_URL, FACILITATOR_API_KEY (if required)
 *   VERIFIER_URL, VERIFIER_ADDRESS       the deployed verifier
 *   E2E_BUYER_PRIVATE_KEY                 holds at least 1 USDC
 *   E2E_SELLER_PRIVATE_KEY                holds HYPE and at least 0.2 USDC (the refund float)
 *   E2E_DELIVERY_PRIVATE_KEY              the seller's delivery key (published by the run if needed)
 *   EVIDENCE_REPO, GITHUB_TOKEN           where delivered bytes are published (the verifier's evidence bucket)
 *   EVIDENCE_BRANCH, EVIDENCE_BASE_URL    optional, as for `aeacus canary`
 *
 * It writes a report to e2e/elysium/reports/<network>-<time>.json with every pact id and transaction.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createPublicClient, http, type Hex, type PublicClient } from "viem";
import { loadNetworkConfig } from "@aeacus/core";
import { runScenarios } from "../src/scenarios.ts";
import { ROOT } from "../src/processes.ts";

const env = process.env;
const enabled = Boolean(env.E2E_BUYER_PRIVATE_KEY);

function need(name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

/** Publishes bytes to a GitHub repository by their sha256, then waits until the raw URL serves them. */
async function publishToGitHub(bytes: Uint8Array): Promise<{ uri: string; sha256: string }> {
  const repo = need("EVIDENCE_REPO");
  const branch = env.EVIDENCE_BRANCH?.trim() || "main";
  const base = env.EVIDENCE_BASE_URL?.trim() || `https://raw.githubusercontent.com/${repo}/${branch}/`;
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const headers = { authorization: `Bearer ${need("GITHUB_TOKEN")}`, accept: "application/vnd.github+json", "user-agent": "aeacus-e2e" };
  const existing = await fetch(`https://api.github.com/repos/${repo}/contents/${sha256}?ref=${encodeURIComponent(branch)}`, { headers });
  if (existing.status === 404) {
    const put = await fetch(`https://api.github.com/repos/${repo}/contents/${sha256}`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ message: `e2e evidence ${sha256}`, content: Buffer.from(bytes).toString("base64"), branch }),
    });
    if (!put.ok) throw new Error(`the evidence repository refused the file: HTTP ${put.status}`);
  } else if (!existing.ok) throw new Error(`the evidence repository could not be read: HTTP ${existing.status}`);
  const uri = `${base}${sha256}`;
  for (let i = 0; i < 18; i++) {
    const res = await fetch(uri, { cache: "no-store" }).catch(() => null);
    if (res?.ok && createHash("sha256").update(new Uint8Array(await res.arrayBuffer())).digest("hex") === sha256) return { uri, sha256 };
    await new Promise((r) => setTimeout(r, 10_000));
  }
  throw new Error(`${uri} was not served within 3 minutes`);
}

it.skipIf(!enabled)("every scenario on a real Elysium deployment", async () => {
  const network = loadNetworkConfig(env);
  const publicClient = createPublicClient({ transport: http(network.rpcUrl) }) as PublicClient;
  const results = await runScenarios({
    network,
    publicClient,
    ...(env.FACILITATOR_API_KEY ? { facilitatorApiKey: env.FACILITATOR_API_KEY } : {}),
    verifierUrl: need("VERIFIER_URL"),
    verifierAddress: need("VERIFIER_ADDRESS") as Hex,
    buyerKey: need("E2E_BUYER_PRIVATE_KEY") as Hex,
    sellerKey: need("E2E_SELLER_PRIVATE_KEY") as Hex,
    deliveryKey: need("E2E_DELIVERY_PRIVATE_KEY") as Hex,
    publishEvidence: publishToGitHub,
    log: (m) => console.error(`e2e:elysium ${m}`),
  });
  const dir = join(ROOT, "e2e/elysium/reports");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${network.network}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, `${JSON.stringify({ network: network.network, chainId: network.chainId, pactContract: network.pactContract, results }, null, 2)}\n`);
  console.error(`e2e:elysium report: ${file}`);
  expect(results).toHaveLength(5);
}, 900_000);
