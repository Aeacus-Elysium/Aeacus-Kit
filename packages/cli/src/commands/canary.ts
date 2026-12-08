/**
 * `aeacus canary`: one complete pact on a live network, checked at every step (ROADMAP K-27).
 *
 * 1. Buy from your canary seller (the same path as `aeacus demo`) and check the receipt.
 * 2. Publish the delivered bytes to the evidence store, by their sha256, and wait until they are served.
 * 3. Ask your verifier for a verdict on them. The demo seller always delivers valid JSON, so the
 *    only healthy answer is a signed ALLOW.
 * 4. Sweep the seller's USDC back to the buyer, so the canary never runs dry (the seller key pays HYPE gas).
 * 5. POST the result to `CANARY_REPORT_URL`, when set, for your status page or alerting.
 *
 * Every step that fails is named in the result; a step after a failure is not attempted, and the run
 * is reported as failed. Nothing is retried silently.
 */
import { createHash } from "node:crypto";
import { createAeacus, topUp, type Pact } from "@aeacus/agent";
import {
  DiscoveryBazaar,
  GateManual,
  NoVerdictError,
  ReputationIdentity,
  VerdictRequestError,
  VerifierWitness,
  WalletKeypair,
  type VerdictOutput,
} from "@aeacus/adapters";
import { fromUnits, privateKeyToAccount, sameAddress, chainIdFromCaip2, type NetworkConfig } from "@aeacus/core";
import { erc20Abi, publicClientFor } from "@aeacus/contracts-client";
import { checkReceipt, readOffer, type DemoOffer } from "./demo.ts";
import { cliNetwork, CliConfigError, keyFromEnv, NETWORK_ENV_HELP } from "../network.ts";

export const CANARY_STAGES = ["offer", "buy", "receipt", "evidence", "verdict", "sweep"] as const;
export type CanaryStage = (typeof CANARY_STAGES)[number];

export interface CanaryResult {
  ok: boolean;
  /** The step that failed, when one did. */
  failedAt?: CanaryStage;
  error?: string;
  sellerUrl: string;
  pactId?: string;
  paymentTx?: string;
  receiptVerified: boolean;
  evidenceUri?: string;
  verdict?: "ALLOW" | "DENY";
  envelopeRef?: string;
  /** Whether the seller's USDC went back to the buyer; a failed sweep does not fail the run. */
  swept?: boolean;
  sweepError?: string;
  startedAt: string;
  durationMs: number;
}

export interface CanaryDeps {
  readOffer(url: string): Promise<DemoOffer>;
  buy(offer: DemoOffer, url: string): Promise<Pact>;
  /** Makes `bytes` fetchable under the verifier's evidence bucket; returns the URI. */
  publishEvidence(bytes: Uint8Array, sha256: string, pactId: string): Promise<string>;
  requestVerdict(pact: Pact, evidence: { uri: string; sha256: string; mimeType: string }): Promise<VerdictOutput>;
  /** Returns the seller's USDC to the buyer. Absent when the seller's key is not available. */
  sweep?(): Promise<void>;
  now(): Date;
}

export async function runCanary(sellerUrl: string, deps: CanaryDeps): Promise<CanaryResult> {
  const started = deps.now();
  const result: CanaryResult = { ok: false, sellerUrl, receiptVerified: false, startedAt: started.toISOString(), durationMs: 0 };
  const done = (stage?: CanaryStage, error?: unknown): CanaryResult => {
    if (stage) {
      result.failedAt = stage;
      result.error = error instanceof Error ? error.message : String(error);
    }
    result.ok = !stage;
    result.durationMs = deps.now().getTime() - started.getTime();
    return result;
  };

  let offer: DemoOffer;
  try {
    offer = await deps.readOffer(sellerUrl);
  } catch (e) {
    return done("offer", e);
  }

  let pact: Pact;
  try {
    pact = await deps.buy(offer, sellerUrl);
    result.pactId = pact.terms.pactId;
    if (pact.paymentTx) result.paymentTx = pact.paymentTx;
  } catch (e) {
    return done("buy", e);
  }

  const problem = await checkReceipt(pact, offer.deliveryKey);
  if (problem) return done("receipt", problem);
  result.receiptVerified = true;

  const sha256 = createHash("sha256").update(pact.body).digest("hex");
  try {
    result.evidenceUri = await deps.publishEvidence(pact.body, sha256, pact.terms.pactId);
  } catch (e) {
    return done("evidence", e);
  }

  try {
    const verdict = await deps.requestVerdict(pact, { uri: result.evidenceUri, sha256, mimeType: "application/json" });
    result.verdict = verdict.verdict;
    result.envelopeRef = verdict.envelopeRef;
    if (verdict.verdict !== "ALLOW") return done("verdict", "the verifier signed a DENY for a delivery that meets its condition");
  } catch (e) {
    if (e instanceof NoVerdictError) return done("verdict", `no verdict: ${e.reason}`);
    if (e instanceof VerdictRequestError) return done("verdict", e.message);
    return done("verdict", e);
  }

  if (deps.sweep) {
    try {
      await deps.sweep();
      result.swept = true;
    } catch (e) {
      // The pact itself worked; an unswept 0.01 only shortens how long the buyer lasts.
      result.swept = false;
      result.sweepError = e instanceof Error ? e.message : String(e);
    }
  }
  return done();
}

// ------------------------------------------------------------------------------------------ real deps

export interface CanaryEnv {
  network: NetworkConfig;
  buyerKey: `0x${string}`;
  /** The seller's key; when set, the seller's USDC is swept back to the buyer after each run. */
  sellerKey?: `0x${string}`;
  sellerUrl: string;
  verifierUrl: string;
  /** Accept only verdicts signed by this address. */
  verifierAddress?: string;
  /** Spend cap per run, in USDC. */
  max: string;
  /** `owner/name` of the GitHub repository the delivered bytes are published to, and its branch. */
  evidenceRepo: string;
  evidenceBranch: string;
  /** Where the verifier fetches published evidence from; it must be under the verifier's evidence bucket. */
  evidenceBaseUrl: string;
  githubToken: string;
  reportUrl?: string;
  reportToken?: string;
}

export const CANARY_ENV_HELP = `${NETWORK_ENV_HELP}
  CANARY_BUYER_KEY          the buying agent's key (needs USDC, not gas)
  CANARY_SELLER_KEY         optional: the seller's key, to sweep its USDC back (needs HYPE for gas)
  CANARY_SELLER_URL         the pact-protected route to buy from
  CANARY_MAX                optional spend cap per run in USDC (default 0.05)
  VERIFIER_URL              your verifier
  VERIFIER_ADDRESS          optional: refuse verdicts not signed by this address
  EVIDENCE_REPO             owner/name of the GitHub repository evidence is published to
  EVIDENCE_BRANCH           optional, default main
  EVIDENCE_BASE_URL         optional, default https://raw.githubusercontent.com/<repo>/<branch>/
  GITHUB_TOKEN              may write to EVIDENCE_REPO
  CANARY_REPORT_URL         optional: the result is POSTed here as JSON
  CANARY_REPORT_TOKEN       optional: sent as a bearer token with the report`;

export function canaryEnv(env: NodeJS.ProcessEnv): CanaryEnv | string[] {
  const problems: string[] = [];
  let network: NetworkConfig | undefined;
  try {
    network = cliNetwork(env);
  } catch (e) {
    if (e instanceof CliConfigError) problems.push(...e.problems);
    else throw e;
  }
  const key = (name: string, required: boolean) => {
    if (!env[name]?.trim()) {
      if (required) problems.push(`${name} is not set`);
      return undefined;
    }
    try {
      return keyFromEnv(env, name);
    } catch (e) {
      problems.push(...(e as CliConfigError).problems);
      return undefined;
    }
  };
  const buyerKey = key("CANARY_BUYER_KEY", true);
  const sellerKey = key("CANARY_SELLER_KEY", false);
  const url = (name: string, required: boolean) => {
    const v = env[name]?.trim();
    if (!v) {
      if (required) problems.push(`${name} is not set`);
      return undefined;
    }
    if (!/^https?:\/\//.test(v)) problems.push(`${name} is not an http(s) URL`);
    return v;
  };
  const sellerUrl = url("CANARY_SELLER_URL", true);
  const verifierUrl = url("VERIFIER_URL", true);
  const reportUrl = url("CANARY_REPORT_URL", false);
  const evidenceRepo = env.EVIDENCE_REPO?.trim();
  if (!evidenceRepo) problems.push("EVIDENCE_REPO is not set (owner/name of the repository evidence is published to)");
  else if (!/^[\w.-]+\/[\w.-]+$/.test(evidenceRepo)) problems.push("EVIDENCE_REPO must look like owner/name");
  if (!env.GITHUB_TOKEN) problems.push("GITHUB_TOKEN is not set (it publishes the delivered bytes as evidence)");
  const max = env.CANARY_MAX?.trim() || "0.05";
  if (!/^\d+(\.\d{1,6})?$/.test(max)) problems.push("CANARY_MAX must be a USDC amount like 0.05");
  if (problems.length) return problems;
  const branch = env.EVIDENCE_BRANCH?.trim() || "main";
  return {
    network: network!,
    buyerKey: buyerKey!,
    ...(sellerKey ? { sellerKey } : {}),
    sellerUrl: sellerUrl!,
    verifierUrl: verifierUrl!,
    ...(env.VERIFIER_ADDRESS?.trim() ? { verifierAddress: env.VERIFIER_ADDRESS.trim() } : {}),
    max,
    evidenceRepo: evidenceRepo!,
    evidenceBranch: branch,
    evidenceBaseUrl: env.EVIDENCE_BASE_URL?.trim() || `https://raw.githubusercontent.com/${evidenceRepo}/${branch}/`,
    githubToken: env.GITHUB_TOKEN!,
    ...(reportUrl ? { reportUrl } : {}),
    ...(env.CANARY_REPORT_TOKEN ? { reportToken: env.CANARY_REPORT_TOKEN } : {}),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function realCanaryDeps(cfg: CanaryEnv, fetchImpl: typeof fetch = globalThis.fetch): CanaryDeps {
  const wallet = new WalletKeypair(cfg.buyerKey);
  const verifier = new VerifierWitness({ verifierUrl: cfg.verifierUrl, fetchImpl, ...(cfg.verifierAddress ? { verifierAddress: cfg.verifierAddress } : {}) });
  const github = (path: string, init: RequestInit = {}) =>
    fetchImpl(`https://api.github.com/repos/${cfg.evidenceRepo}/${path}`, {
      ...init,
      headers: { authorization: `Bearer ${cfg.githubToken}`, accept: "application/vnd.github+json", "user-agent": "aeacus-canary", ...init.headers },
    });

  return {
    now: () => new Date(),
    readOffer: (url) => readOffer(url, fetchImpl),
    async buy(offer, url) {
      if (chainIdFromCaip2(offer.requirement.network) !== cfg.network.chainId) {
        throw new Error(`the seller is on ${offer.requirement.network}, the canary is configured for chain ${cfg.network.chainId}`);
      }
      if (!sameAddress(offer.pactContract, cfg.network.pactContract)) {
        throw new Error(`the seller names pact contract ${offer.pactContract}, the canary trusts ${cfg.network.pactContract}`);
      }
      const agent = createAeacus({
        network: cfg.network,
        wallet,
        verifierUrl: cfg.verifierUrl,
        fetchImpl,
        adapters: {
          discovery: new DiscoveryBazaar({ listings: [] }),
          reputation: new ReputationIdentity(),
          gate: new GateManual({ maxAutoApproveAmount: cfg.max }),
          verifier,
        },
      });
      return agent.buy(
        { resourceUrl: url, seller: offer.requirement.payTo, mode: offer.mode, price: offer.price, verifier: offer.verifier, refundWindowSeconds: offer.refundWindowSeconds, score: 1 },
        { condition: offer.condition, idempotencyKey: `canary_${Date.now()}`, fetchImpl },
      );
    },
    async publishEvidence(bytes, sha256, pactId) {
      const uri = `${cfg.evidenceBaseUrl}${sha256}`;
      const existing = await github(`contents/${sha256}?ref=${encodeURIComponent(cfg.evidenceBranch)}`);
      if (existing.status === 404) {
        const put = await github(`contents/${sha256}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: `canary: delivery for pact ${pactId}`, content: Buffer.from(bytes).toString("base64"), branch: cfg.evidenceBranch }),
        });
        if (!put.ok) throw new Error(`the evidence store refused the file: HTTP ${put.status}`);
      } else if (!existing.ok) {
        throw new Error(`the evidence store could not be read: HTTP ${existing.status}`);
      }
      // The raw host serves new files after a short delay; the verifier reads from there.
      for (let i = 0; i < 18; i++) {
        const res = await fetchImpl(uri, { cache: "no-store" }).catch(() => null);
        if (res?.ok) {
          const served = createHash("sha256").update(new Uint8Array(await res.arrayBuffer())).digest("hex");
          if (served === sha256) return uri;
        }
        await sleep(10_000);
      }
      throw new Error(`${uri} was not served within 3 minutes of publishing`);
    },
    requestVerdict: (pact, evidence) =>
      verifier.requestVerdict({ terms: pact.terms, evidence: [evidence], ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}) }),
    ...(cfg.sellerKey
      ? {
          async sweep() {
            const seller = privateKeyToAccount(cfg.sellerKey!);
            const client = publicClientFor(cfg.network.chainId, cfg.network.rpcUrl);
            const balance = await client.readContract({ address: cfg.network.usdc as `0x${string}`, abi: erc20Abi, functionName: "balanceOf", args: [seller.address] });
            if (balance === 0n) return;
            await topUp(wallet.address(), fromUnits(balance), { network: cfg.network, funder: seller });
          },
        }
      : {}),
  };
}

/** POSTs the result as JSON to `url`. Returns why it could not, or null. */
export async function reportCanary(result: CanaryResult, url: string, token: string | undefined, fetchImpl: typeof fetch = globalThis.fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
      body: JSON.stringify(result),
      signal: AbortSignal.timeout(30_000),
    });
    return res.ok ? null : `the report endpoint answered HTTP ${res.status}`;
  } catch (e) {
    return `the report endpoint could not be reached: ${e instanceof Error ? e.message : String(e)}`;
  }
}

export interface CanaryCommandOptions {
  env?: NodeJS.ProcessEnv;
  log?: (m: string) => void;
  error?: (m: string) => void;
  fetchImpl?: typeof fetch;
}

export async function canary(args: string[], options: CanaryCommandOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;
  if (args.includes("--help") || args.includes("-h")) {
    log(`usage: aeacus canary\n\nBuys once, publishes the delivery as evidence, asks for a verdict, and reports.\n\n${CANARY_ENV_HELP}`);
    return;
  }
  const cfg = canaryEnv(options.env ?? process.env);
  if (Array.isArray(cfg)) {
    errorLog(`✗ the canary is not configured:\n- ${cfg.join("\n- ")}\n\n${CANARY_ENV_HELP}`);
    process.exitCode = 2;
    return;
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const result = await runCanary(cfg.sellerUrl, realCanaryDeps(cfg, fetchImpl));
  log(JSON.stringify(result, null, 2));
  if (cfg.reportUrl) {
    const problem = await reportCanary(result, cfg.reportUrl, cfg.reportToken, fetchImpl);
    if (problem) {
      errorLog(`✗ the run was not recorded: ${problem}`);
      process.exitCode = 1;
    }
  }
  if (!result.ok) {
    errorLog(`✗ canary failed at ${result.failedAt}: ${result.error}`);
    process.exitCode = 1;
  }
}
