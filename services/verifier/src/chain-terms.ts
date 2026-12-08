/**
 * Checks a verdict request's terms against sources the caller can't edit. ADR-019.
 *
 * The contract trusts any attestation whose `pactId` and `conditionHash` match the pact and that the pact's
 * verifier signed, so the verifier must judge the pact's own frozen condition, for the pact's own parties and
 * cap, against a delivery receipt signed by the pact's own seller. Terms that disagree with the chain are
 * refused before anything is signed. Both modes are on-chain: an escrow pact holds the cap, an exact-refund
 * payment is recorded as `Paid`.
 */
import { conditionHash, pactId as derivePactId, sameAddress, toUnits, type PactTerms } from "@aeacus/core";
import { aeacusRefundVaultAbi, PactState, publicClientFor, readPact, readSellerProfile, ZERO_ADDRESS } from "@aeacus/contracts-client";
import type { Hex, PublicClient } from "viem";
import { challengeUrlFromValue } from "./non-delivery.ts";

/** The fields of an on-chain pact that the request's terms must match. */
export interface OnChainPact {
  buyer: string;
  seller: string;
  /** Base units. */
  cap: bigint;
  /** Hex, no 0x. */
  conditionHash: string;
  /** `PactState`: 1 Funded, 2 Allowed, 3 Denied, 4 Settled, 5 Released, 6 Paid. */
  state: number;
  /** The verifier an escrow pact accepts; the zero address for an exact payment. */
  verifier: string;
  /** Unix seconds. */
  openedAt: number;
  /** Unix seconds; after it the contract refuses `recordVerdict`. */
  verdictDeadline: number;
}

export interface ChainReader {
  chainId: number;
  /** The configured pact contract; pact ids commit to it (ADR-027). */
  pactContract: string;
  /** The pact, or null when the contract has no pact with this id. Throws when the chain can't be read. */
  getPact(pactIdHex: string): Promise<OnChainPact | null>;
  /** The seller's published delivery key (SellerRegistry), or null. Throws when the chain can't be read. */
  sellerDeliveryKey(seller: string): Promise<string | null>;
  /** The seller's published challenge endpoint (ADR-025), or null. Throws when the chain can't be read. */
  sellerChallengeUrl?(seller: string): Promise<string | null>;
  /** The seller's refund window in the refund vault (seconds), or null when no vault is configured. */
  sellerRefundWindow?(seller: string): Promise<number | null>;
  /** Unix seconds of the latest block. */
  now(): Promise<number>;
}

/**
 * Returns why the terms can't be judged; an empty list means they match the chain. `verifierAddress` is
 * this verifier: it judges only pacts that name it.
 */
export async function checkTermsAgainstChain(terms: PactTerms, milestone: string, reader: ChainReader, verifierAddress: string): Promise<string[]> {
  const problems: string[] = [];
  const condHash = conditionHash(terms.condition);
  if (terms.conditionHash.toLowerCase() !== condHash) problems.push("conditionHash is not the hash of condition");
  if (terms.chainId !== reader.chainId) problems.push(`chainId ${terms.chainId} is not this verifier's chain (${reader.chainId})`);
  if (!sameAddress(terms.pactContract, reader.pactContract)) problems.push("pactContract is not the pact contract this verifier serves");
  if (!sameAddress(terms.verifier, verifierAddress)) problems.push("the terms name another verifier");

  let derived: string | undefined;
  try {
    derived = derivePactId({ chainId: reader.chainId, pactContract: reader.pactContract, buyer: terms.buyer, seller: terms.seller, nonce: BigInt(terms.nonce), conditionHash: condHash });
  } catch {
    problems.push("buyer, seller or nonce can't derive a pact id");
  }
  if (derived !== undefined && derived !== terms.pactId.toLowerCase().replace(/^0x/, "")) {
    problems.push("pactId is not derived from the chain, contract, buyer, seller, nonce and the condition");
  }

  const pact = await reader.getPact(terms.pactId.toLowerCase().replace(/^0x/, ""));
  if (!pact) {
    problems.push("no pact with this pactId on the configured pact contract");
  } else {
    const exact = pact.state === PactState.Paid;
    if (terms.mode === "exact-refund" && !exact) problems.push("the pact on-chain is not an exact payment");
    if (terms.mode === "escrow" && exact) problems.push("the pact on-chain is an exact payment, not an escrow");
    if (!sameAddress(pact.buyer, terms.buyer)) problems.push("buyer does not match the pact on-chain");
    if (!sameAddress(pact.seller, terms.seller)) problems.push("seller does not match the pact on-chain");
    // An escrow pact snapshots the verifier whose attestation it accepts; an exact payment records none.
    if (!exact && !sameAddress(pact.verifier, verifierAddress)) problems.push("the pact on-chain names another verifier");
    if (pact.conditionHash.toLowerCase().replace(/^0x/, "") !== condHash) problems.push("condition does not match the pact's conditionHash on-chain");
    let cap: bigint | undefined;
    try {
      cap = toUnits(terms.cap);
    } catch {
      problems.push("cap is not a valid amount");
    }
    if (cap !== undefined && cap !== pact.cap) problems.push("cap does not match the pact on-chain");
    if (terms.mode === "escrow" && milestone === "delivery") {
      if (pact.state !== PactState.Funded) problems.push("the pact is no longer waiting for a verdict");
      // A verdict the contract can no longer record would only use up the pact's one attestation.
      else if ((await reader.now()) > pact.verdictDeadline) problems.push("the pact is past its verdict deadline; the contract would refuse the verdict");
    }
  }

  problems.push(...(await deliveryKeyProblems(terms, reader)));
  return problems;
}

async function deliveryKeyProblems(terms: PactTerms, reader: ChainReader): Promise<string[]> {
  if (!terms.deliveryKey) return ["deliveryKey is required"];
  if (sameAddress(terms.deliveryKey, terms.seller)) return [];
  const published = await reader.sellerDeliveryKey(terms.seller);
  if (published && sameAddress(published, terms.deliveryKey)) return [];
  return ["deliveryKey is neither the seller address nor the delivery key it published in the seller registry"];
}

export interface RpcChainReaderOptions {
  chainId: number;
  rpcUrl: string;
  pactContract: string;
  /** Where sellers publish delivery keys and challenge URLs. Without it only `deliveryKey == seller` is accepted. */
  sellerRegistry?: string;
  /** The refund vault, whose per-seller window bounds disputes. */
  refundVault?: string;
  publicClient?: PublicClient;
}

/** Reads pacts from the configured pact contract and seller profiles from the seller registry. */
export function rpcChainReader(options: RpcChainReaderOptions): ChainReader {
  const client = options.publicClient ?? publicClientFor(options.chainId, options.rpcUrl);
  const profile = (seller: string) => (options.sellerRegistry ? readSellerProfile(client, options.sellerRegistry, seller) : Promise.resolve(null));
  return {
    chainId: options.chainId,
    pactContract: options.pactContract,
    async getPact(pactIdHex) {
      const p = await readPact(client, options.pactContract, pactIdHex);
      if (!p) return null;
      return {
        buyer: p.buyer,
        seller: p.seller,
        cap: p.cap,
        conditionHash: p.conditionHash.slice(2),
        state: p.state,
        verifier: p.verifier,
        openedAt: Number(p.openedAt),
        verdictDeadline: Number(p.verdictDeadline),
      };
    },
    async sellerDeliveryKey(seller) {
      const p = await profile(seller);
      return p && p.deliveryKey !== ZERO_ADDRESS ? p.deliveryKey : null;
    },
    async sellerChallengeUrl(seller) {
      const p = await profile(seller);
      return p ? challengeUrlFromValue(p.challengeUrl) : null;
    },
    async sellerRefundWindow(seller) {
      if (!options.refundVault) return null;
      const [, , refundWindow] = await client.readContract({ address: options.refundVault as Hex, abi: aeacusRefundVaultAbi, functionName: "merchants", args: [seller as Hex] });
      return Number(refundWindow);
    },
    async now() {
      return Number((await client.getBlock({ blockTag: "latest" })).timestamp);
    },
  };
}
