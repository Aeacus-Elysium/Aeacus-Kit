/**
 * Smallest autonomous buyer agent (ROADMAP K-15).
 *
 * Reads what a pact-protected seller offers, refuses anything above its spend cap or judged by a verifier it
 * does not trust, pays in USDC on Elysium (a Permit2 signature: the agent holds no gas), and checks the
 * seller's signed delivery receipt before it believes what arrived.
 *
 *   AEACUS_NETWORK, ELYSIUM_RPC_URL, USDC_ADDRESS, PACT_CONTRACT_ADDRESS, RECEIPT_ANCHOR_ADDRESS,
 *   FACILITATOR_URL   the chain and your Aeacus deployment
 *   AGENT_PRIVATE_KEY the buyer's key (fund it with USDC: `aeacus agent-topup`)
 *   SELLER_URL        the paid route
 *   VERIFIER_ADDRESS  the verifier you trust; VERIFIER_URL where it answers
 *   MAX_PRICE         refuse to pay more than this, in USDC (default 0.25)
 */
import { createHash } from "node:crypto";
import { createAeacus, readOffer, type Pact, type PaymentProvider } from "@aeacus/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair } from "@aeacus/adapters";
import { deliveryTypedData, isTypedSignatureBy, loadNetworkConfig, toUnits, type NetworkConfig } from "@aeacus/core";
import type { PublicClient } from "viem";

export interface AgentBuyerOptions {
  env?: NodeJS.ProcessEnv;
  /** Overrides the network read from the environment (tests). */
  network?: NetworkConfig;
  privateKey?: `0x${string}`;
  sellerUrl?: string;
  verifierAddress?: string;
  maxPrice?: string;
  /** Replaces the built-in Permit2 payment signer. */
  payment?: PaymentProvider;
  publicClient?: PublicClient;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

export interface AgentBuyerResult {
  pact: Pact;
  /** True when the receipt is the seller's delivery key's signature over exactly these bytes. */
  receiptVerified: boolean;
}

export async function runAgentBuyer(options: AgentBuyerOptions = {}): Promise<AgentBuyerResult> {
  const env = options.env ?? process.env;
  const log = options.log ?? console.log;
  const need = (value: string | undefined, name: string): string => {
    if (!value?.trim()) throw new Error(`${name} is not set`);
    return value.trim();
  };
  const network = options.network ?? loadNetworkConfig(env);
  const privateKey = (options.privateKey ?? need(env.AGENT_PRIVATE_KEY, "AGENT_PRIVATE_KEY")) as `0x${string}`;
  const sellerUrl = options.sellerUrl ?? need(env.SELLER_URL, "SELLER_URL");
  const verifierAddress = options.verifierAddress ?? need(env.VERIFIER_ADDRESS, "VERIFIER_ADDRESS");
  const maxPrice = options.maxPrice ?? env.MAX_PRICE ?? "0.25";
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const offer = await readOffer(sellerUrl, { fetchImpl });
  log(`Seller ${offer.listing.seller} offers ${offer.listing.price} USDC (${offer.listing.mode}) for ${String(offer.condition.kind)}`);
  if (BigInt(offer.requirement.amount) > toUnits(maxPrice)) throw new Error(`refusing: ${offer.listing.price} USDC is more than MAX_PRICE ${maxPrice}`);

  const wallet = new WalletKeypair(privateKey);
  const verifierUrl = env.VERIFIER_URL ?? "";
  const aeacus = createAeacus({
    network,
    wallet,
    verifierUrl,
    fetchImpl,
    ...(options.payment ? { payment: options.payment } : {}),
    ...(options.publicClient ? { publicClient: options.publicClient } : {}),
    adapters: {
      discovery: new DiscoveryBazaar({ listings: [] }),
      reputation: new ReputationIdentity(),
      gate: new GateManual({ maxAutoApproveAmount: maxPrice }),
      verifier: new VerifierWitness({ verifierUrl: verifierUrl || "http://verifier.invalid", verifierAddress, fetchImpl }),
    },
  });

  log(`Agent ${wallet.address()} buying from ${sellerUrl}`);
  // The trusted verifier, not the one the 402 names: `buy` refuses a seller that names another.
  const pact = await aeacus.buy({ ...offer.listing, verifier: verifierAddress }, { condition: offer.condition, idempotencyKey: `buy_${Date.now()}`, fetchImpl });

  const receiptVerified = await verifyReceipt(pact);
  log(`Pact ${pact.terms.pactId} paid${pact.paymentTx ? ` in ${pact.paymentTx}` : ""}`);
  log(`Receipt ${receiptVerified ? "verified" : "NOT verified: keep the pact id and dispute"}`);
  log(`Delivered: ${new TextDecoder().decode(pact.body)}`);
  return { pact, receiptVerified };
}

/** The receipt covers these bytes and is signed by the delivery key the terms name. */
export async function verifyReceipt(pact: Pact): Promise<boolean> {
  const m = /^\s*sha256=([0-9a-fA-F]{64});\s*sig=(0x[0-9a-fA-F]{130})\s*$/.exec(pact.deliveryReceipt ?? "");
  if (!m || !pact.terms.deliveryKey) return false;
  const sha = m[1]!.toLowerCase();
  if (sha !== createHash("sha256").update(pact.body).digest("hex")) return false;
  const typed = deliveryTypedData({ chainId: pact.terms.chainId, pactContract: pact.terms.pactContract }, pact.terms.pactId, sha);
  return isTypedSignatureBy(typed, m[2]!, pact.terms.deliveryKey);
}

const isMain = process.argv[1] && (process.argv[1].endsWith("index.ts") || process.argv[1].endsWith("index.js"));
if (process.env.NODE_ENV !== "test" && isMain) {
  runAgentBuyer().catch((err: unknown) => {
    console.error(`Agent buyer error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
