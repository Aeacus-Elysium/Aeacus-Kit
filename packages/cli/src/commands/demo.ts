/**
 * `aeacus demo`: one real purchase, start to finish (ROADMAP K-24).
 *
 * Reads the seller's 402 and shows what it offers; refuses anything above `--max`, on another chain, or
 * through a pact contract other than the one you configured; pays with the agent's key (a Permit2
 * signature the facilitator submits, so the agent needs no gas); and checks the delivery receipt against
 * the seller's delivery key before saying the purchase worked. `--dry-run` stops after showing the terms
 * and needs no key. Elysium mainnet needs `AEACUS_CONFIRM_REAL_FUNDS=true`.
 */
import { createHash } from "node:crypto";
import { createAeacus, type Pact, type PaymentProvider } from "@aeacus/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, WalletKeypair, type Verifier } from "@aeacus/adapters";
import { aeacusTermsOf, chainIdFromCaip2, deliveryTypedData, fromUnits, isTypedSignatureBy, sameAddress, toUnits, type NetworkConfig } from "@aeacus/core";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequirements } from "@x402/core/types";
import type { PublicClient } from "viem";
import { cliNetwork, CliConfigError, keyFromEnv, NETWORK_ENV_HELP } from "../network.ts";

const DEFAULT_MAX = "0.05";

export interface DemoCommandOptions {
  log?: (msg: string) => void;
  error?: (msg: string) => void;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** Reads allowances and the chain clock; default: `ELYSIUM_RPC_URL`. */
  publicClient?: PublicClient;
  /** Replaces the x402 payment signer (tests). */
  payment?: PaymentProvider;
}

interface Args {
  seller?: string;
  max: string;
  dryRun: boolean;
}

function parseArgs(args: string[], env: NodeJS.ProcessEnv): Args | string {
  const out: Args = { ...(env.DEMO_SELLER_URL ? { seller: env.DEMO_SELLER_URL } : {}), max: DEFAULT_MAX, dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    try {
      if (a === "--seller") out.seller = value();
      else if (a === "--max") out.max = value();
      else if (a === "--dry-run") out.dryRun = true;
      else return `unknown option ${a}`;
    } catch (e) {
      return (e as Error).message;
    }
  }
  if (!out.seller) return "no seller: pass --seller <url> or set DEMO_SELLER_URL";
  try {
    toUnits(out.max);
  } catch {
    return `--max must be a USDC amount like 0.05, not "${out.max}"`;
  }
  return out;
}

const USAGE = `usage: aeacus demo --seller <url> [--max <usdc>] [--dry-run]

Buys once from a pact-protected seller and checks what came back.
  --seller   the paid URL (or DEMO_SELLER_URL)
  --max      refuse to pay more than this (default ${DEFAULT_MAX} USDC)
  --dry-run  show the seller's terms and stop; needs no key

${NETWORK_ENV_HELP}
  AGENT_PRIVATE_KEY         the paying agent's key; it needs USDC, not gas`;

/** What the seller's 402 offers, as the demo reads it. */
export interface DemoOffer {
  requirement: PaymentRequirements;
  mode: "exact-refund" | "escrow";
  price: string;
  condition: Record<string, unknown>;
  /** The address that signs the seller's delivery receipts. */
  deliveryKey: string;
  /** The verifier the seller named. */
  verifier: string;
  pactContract: string;
  chainId: number;
  refundWindowSeconds: number;
}

export async function readOffer(url: string, fetchImpl: typeof fetch): Promise<DemoOffer> {
  let res: Response;
  try {
    res = await fetchImpl(url, { method: "POST", signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new Error(`could not reach ${url}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  if (res.status !== 402) {
    const detail = res.status === 503 ? " (the seller says it is not configured)" : "";
    throw new Error(`${url} answered HTTP ${res.status}${detail}, not 402 Payment Required; it is not a pact-protected route`);
  }
  const body = await res.json().catch(() => undefined);
  let paymentRequired;
  try {
    paymentRequired = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((n) => res.headers.get(n), body);
  } catch {
    throw new Error("the seller's 402 is not valid x402 v2");
  }
  const requirement = paymentRequired.accepts[0];
  if (!requirement) throw new Error("the seller's 402 offers no payment scheme");
  let terms;
  try {
    terms = aeacusTermsOf(requirement);
  } catch (e) {
    throw new Error(`the seller's 402 has no usable Aeacus terms: ${(e as Error).message}`, { cause: e });
  }
  return {
    requirement,
    mode: terms.mode,
    price: fromUnits(BigInt(requirement.amount)),
    condition: terms.condition,
    deliveryKey: terms.deliveryKey,
    verifier: terms.verifier,
    pactContract: terms.pactContract,
    chainId: terms.chainId,
    refundWindowSeconds: terms.refundWindowSeconds,
  };
}

/** Null when the receipt is a valid signature by `deliveryKey` over this pact and body; else why not. */
export async function checkReceipt(pact: Pact, deliveryKey: string): Promise<string | null> {
  const header = pact.deliveryReceipt;
  if (!header) return "the seller sent no delivery receipt";
  const m = /^\s*sha256=([0-9a-fA-F]{64});\s*sig=(0x[0-9a-fA-F]{130})\s*$/.exec(header);
  if (!m) return "the delivery receipt is malformed";
  const sha = m[1]!.toLowerCase();
  const actual = createHash("sha256").update(pact.body).digest("hex");
  if (sha !== actual) return `the receipt covers a body hashing to ${sha}, but ${actual} arrived`;
  const typed = deliveryTypedData({ chainId: pact.terms.chainId, pactContract: pact.terms.pactContract }, pact.terms.pactId, sha);
  return (await isTypedSignatureBy(typed, m[2]!, deliveryKey)) ? null : "the receipt is not signed by the seller's delivery key";
}

/** `buy` checks the 402 against the configuration; the demo never asks the verifier anything. */
const noVerifier: Verifier = {
  requestVerdict: () => Promise.reject(new Error("the demo does not ask for verdicts")),
  verifyEnvelope: async () => false,
};

export async function demo(args: string[], options: DemoCommandOptions = {}): Promise<void> {
  const log = options.log ?? console.log;
  const errorLog = options.error ?? console.error;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const parsed = parseArgs(args, env);
  if (typeof parsed === "string") {
    errorLog(`${parsed}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  let offer: DemoOffer;
  try {
    offer = await readOffer(parsed.seller!, fetchImpl);
  } catch (e) {
    errorLog(`✗ ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }

  log(`Seller offers (${parsed.seller}):`);
  log(`  Pay to:     ${offer.requirement.payTo}`);
  log(`  Price:      ${offer.price} USDC on ${offer.requirement.network}`);
  log(`  Mode:       ${offer.mode}`);
  log(`  Condition:  ${String(offer.condition.kind)}`);
  log(`  Signs with: ${offer.deliveryKey}`);
  log(`  Verifier:   ${offer.verifier}`);

  if (BigInt(offer.requirement.amount) > toUnits(parsed.max)) {
    errorLog(`✗ refusing: ${offer.price} USDC is more than --max ${parsed.max}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.dryRun) {
    log("Dry run: nothing paid.");
    return;
  }

  let network: NetworkConfig;
  let wallet: WalletKeypair;
  try {
    network = cliNetwork(env);
    wallet = new WalletKeypair(keyFromEnv(env, "AGENT_PRIVATE_KEY"));
  } catch (e) {
    errorLog(e instanceof CliConfigError ? `✗ ${e.message}` : `✗ ${String(e)}`);
    process.exitCode = 2;
    return;
  }
  if (chainIdFromCaip2(offer.requirement.network) !== network.chainId) {
    errorLog(`✗ refusing: the seller is on ${offer.requirement.network}, you configured chain ${network.chainId}`);
    process.exitCode = 1;
    return;
  }
  if (!sameAddress(offer.pactContract, network.pactContract)) {
    errorLog(`✗ refusing: the seller names pact contract ${offer.pactContract}, you configured ${network.pactContract}`);
    process.exitCode = 1;
    return;
  }

  const aeacus = createAeacus({
    network,
    wallet,
    verifierUrl: "",
    fetchImpl,
    ...(options.publicClient ? { publicClient: options.publicClient } : {}),
    ...(options.payment ? { payment: options.payment } : {}),
    adapters: {
      discovery: new DiscoveryBazaar({ listings: [] }),
      reputation: new ReputationIdentity(),
      gate: new GateManual({ maxAutoApproveAmount: parsed.max }),
      verifier: noVerifier,
    },
  });
  const listing = {
    resourceUrl: parsed.seller!,
    seller: offer.requirement.payTo,
    mode: offer.mode,
    price: offer.price,
    verifier: offer.verifier,
    refundWindowSeconds: offer.refundWindowSeconds,
    score: 1,
  };

  log(`Paying ${offer.price} USDC from ${wallet.address()}…`);
  let pact: Pact;
  try {
    pact = await aeacus.buy(listing, { condition: offer.condition, idempotencyKey: `demo_${Date.now()}`, fetchImpl });
  } catch (e) {
    errorLog(`✗ purchase failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    return;
  }

  const problem = await checkReceipt(pact, offer.deliveryKey);
  log(`Pact:       ${pact.terms.pactId}`);
  if (pact.paymentTx) log(`Payment tx: ${pact.paymentTx}`);
  log(`Delivered:  ${new TextDecoder().decode(pact.body)}`);
  if (problem) {
    errorLog(`✗ ${problem}. You paid; keep the pact id to dispute.`);
    process.exitCode = 1;
    return;
  }
  log("✓ Receipt verified: the seller signed exactly these bytes for this pact.");
}
