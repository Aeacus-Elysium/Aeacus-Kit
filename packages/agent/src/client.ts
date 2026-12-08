/** createAeacus(): the buyer-side entry point. ARCHITECTURE §6.1. */
import type { Certificate, NetworkConfig, PactState } from "@aeacus/core";
import type { Discovery, Gate, RankedListing, Reputation, SearchQuery, Verifier, Wallet } from "@aeacus/adapters";
import type { PublicClient } from "viem";
import { buy, type BuyOptions, type Pact, type PaymentProvider } from "./buy.ts";
import { awaitPact, type AwaitOptions } from "./await.ts";
import { getCertificate } from "./certificate.ts";
import { find } from "./find.ts";
import { readPact, rpcPactReader, type PactChainReader, type PactStatus } from "./pact-read.ts";
import { dispute, type DisputeInput, type DisputeResult } from "./dispute.ts";
import { submitPactCall } from "@aeacus/contracts-client/submit";

export interface AeacusConfig {
  network: NetworkConfig;
  wallet: Wallet;
  verifierUrl: string;
  facilitatorUrl?: string;
  /** Sent to the facilitator's `/pact/submit` when it requires a key. */
  facilitatorApiKey?: string;
  /** Where `certificate()` reads `GET /api/certificates/<pact-id>` from. Default: `CERTIFICATE_URL`. */
  certificateUrl?: string;
  /** Pays for purchases. Default: `x402Payment` with `wallet` (Permit2 signatures, facilitator-paid gas). */
  payment?: PaymentProvider;
  /** Reads the chain. Default: a client for `network.rpcUrl`. */
  publicClient?: PublicClient;
  fetchImpl?: typeof fetch;
  /** Optional custom pact state reader (e.g. for testing). */
  pactReader?: (pactId: string) => Promise<PactState>;
  /** Reads pacts from the chain for `pact()`. Default: the configured pact contract over RPC. */
  chainReader?: PactChainReader;
  adapters: {
    discovery: Discovery;
    reputation: Reputation;
    gate: Gate;
    verifier: Verifier;
  };
}

export interface Aeacus {
  find(query: SearchQuery): Promise<RankedListing[]>;
  buy(listing: RankedListing, options: BuyOptions): Promise<Pact>;
  await(pact: Pact, options?: AwaitOptions): Promise<PactState>;
  certificate(pactId: string): Promise<Certificate>;
  /** The pact's on-chain state, amounts, deadlines and whether it can be released now. */
  pact(pactId: string): Promise<PactStatus>;
  /** A fresh verdict on the pact as the next free `dispute-<n>` milestone. */
  dispute(input: DisputeInput): Promise<DisputeResult>;
  /**
   * Escrow: returns the cap to the buyer through the facilitator, once the contract allows it (a recorded DENY, no
   * verdict by the verdict deadline under `silence: refund`, or an ALLOW not settled by the settle deadline).
   * `release` only ever pays the buyer, so it needs no key. Returns the transaction hash.
   */
  release(pactId: string): Promise<string>;
}

export function createAeacus(config: AeacusConfig): Aeacus {
  return {
    find: (query) => find(config, query),
    buy: (listing, options) => buy(config, listing, options),
    await: (pact, options) => awaitPact(config, pact, options),
    certificate: (pactId) => getCertificate(config, pactId),
    pact: (pactId) => readPact(config.chainReader ?? rpcPactReader(config), pactId),
    dispute: (input) => dispute(config, input),
    release: async (pactId) => {
      const status = await readPact(config.chainReader ?? rpcPactReader(config), pactId);
      if (!status.found) throw new Error(status.reason);
      if (!status.release.now) throw new Error(`the pact cannot be released yet: ${status.release.why}`);
      const out = await submitPactCall(
        { function: "release", pactId: pactId.toLowerCase().replace(/^0x/, "") },
        {
          facilitatorUrl: config.facilitatorUrl ?? config.network.facilitatorUrl,
          network: `eip155:${config.network.chainId}`,
          ...(config.facilitatorApiKey ? { apiKey: config.facilitatorApiKey } : {}),
          ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
        },
      );
      return out.transaction;
    },
  };
}
