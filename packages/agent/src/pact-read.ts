/**
 * Reads one pact from the `AeacusPact` contract and says what the buyer can do about it (ROADMAP K-26).
 *
 * Nothing here is invented: a pact the contract does not have is `found: false` with the reason, and a read
 * that fails throws. Both modes are on-chain: escrow pacts hold the cap, exact-refund pacts are a recorded
 * payment (`paid`). Deadlines are unix seconds, judged against the latest block's timestamp.
 */
import { PactState, publicClientFor, readPact as readOnChain } from "@aeacus/contracts-client";
import { fromUnits } from "@aeacus/core";
import type { AeacusConfig } from "./client.ts";

/** The contract's `Pact`, reduced to what a buyer needs. Amounts in base units. */
export interface RawPact {
  state: number;
  buyer: string;
  seller: string;
  cap: bigint;
  allowedAmount: bigint;
  paidToSeller: bigint;
  returnedToBuyer: bigint;
  openedAt: number;
  verdictDeadline: number;
  settleDeadline: number;
  /** 0 none (exact), 1 refund, 2 pay. */
  silence: number;
  metered: boolean;
  verdictRecorded: boolean;
  verifier: string;
}

export interface PactChainReader {
  /** Null when the contract has no pact with this id. Throws when the chain cannot be read. */
  getPact(pactIdHex: string): Promise<RawPact | null>;
  /** Unix seconds of the latest block. */
  now(): Promise<number>;
}

export type OnChainState = "funded" | "allowed" | "denied" | "settled" | "released" | "paid";

export type PactStatus =
  | {
      found: true;
      pactId: string;
      mode: "escrow" | "exact-refund";
      state: OnChainState;
      buyer: string;
      seller: string;
      /** Decimal USDC. */
      cap: string;
      allowedAmount: string;
      paidToSeller: string;
      returnedToBuyer: string;
      openedAt: number;
      verdictDeadline: number;
      settleDeadline: number;
      silence: "refund" | "pay" | null;
      metered: boolean;
      verdictRecorded: boolean;
      verifier: string;
      /** The block time this read was judged at. */
      now: number;
      /** Whether `release` (which anyone may call) would succeed now, and why. */
      release: { now: boolean; why: string };
    }
  | { found: false; pactId: string; reason: string };

const STATES: Record<number, OnChainState> = {
  [PactState.Funded]: "funded",
  [PactState.Allowed]: "allowed",
  [PactState.Denied]: "denied",
  [PactState.Settled]: "settled",
  [PactState.Released]: "released",
  [PactState.Paid]: "paid",
};

const iso = (t: number) => new Date(t * 1000).toISOString();

/**
 * The contract's release rule, judged at block time `now`. The comparisons are strict, as on-chain, against
 * the latest block, whose successor is always later: "now" is never wrong, "not yet" may be a block early.
 */
export function releaseNow(p: RawPact, now: number): { now: boolean; why: string } {
  const state = STATES[p.state];
  if (state === "paid") return { now: false, why: "an exact payment has no escrow; refunds come from the seller's refund vault" };
  if (state === "settled" || state === "released") return { now: false, why: `the pact is ${state}; nothing is left to release` };
  if (state === "denied") return { now: true, why: "the verifier denied it; release returns the cap to the buyer" };
  if (now > p.settleDeadline) return { now: true, why: `past the settle deadline (${iso(p.settleDeadline)}); release returns the cap to the buyer` };
  if (state === "funded" && !p.metered && p.silence === 1 && now > p.verdictDeadline) {
    return { now: true, why: `no verdict by the verdict deadline (${iso(p.verdictDeadline)}) and the silence policy is refund; release returns the cap to the buyer` };
  }
  if (state === "funded" && !p.metered && p.silence === 1) {
    return { now: false, why: `waiting for a verdict; if none is recorded, release opens after ${iso(p.verdictDeadline)}` };
  }
  return { now: false, why: `release opens after the settle deadline, ${iso(p.settleDeadline)}` };
}

export async function readPact(reader: PactChainReader, pactId: string): Promise<PactStatus> {
  const id = pactId.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(id)) return { found: false, pactId, reason: "a pact id is 64 hexadecimal characters" };
  const [raw, now] = await Promise.all([reader.getPact(id), reader.now()]);
  if (!raw) {
    return { found: false, pactId: id, reason: "the pact contract has no pact with this id; a pact appears once its payment settles" };
  }
  const state = STATES[raw.state];
  if (!state) throw new Error(`the contract returned an unknown state ${raw.state} for pact ${id}`);
  return {
    found: true,
    pactId: id,
    mode: state === "paid" ? "exact-refund" : "escrow",
    state,
    buyer: raw.buyer,
    seller: raw.seller,
    cap: fromUnits(raw.cap),
    allowedAmount: fromUnits(raw.allowedAmount),
    paidToSeller: fromUnits(raw.paidToSeller),
    returnedToBuyer: fromUnits(raw.returnedToBuyer),
    openedAt: raw.openedAt,
    verdictDeadline: raw.verdictDeadline,
    settleDeadline: raw.settleDeadline,
    silence: raw.silence === 2 ? "pay" : raw.silence === 1 ? "refund" : null,
    metered: raw.metered,
    verdictRecorded: raw.verdictRecorded,
    verifier: raw.verifier,
    now,
    release: releaseNow(raw, now),
  };
}

/** Reads the configured pact contract over RPC. */
export function rpcPactReader(config: Pick<AeacusConfig, "network" | "publicClient">): PactChainReader {
  const contract = config.network.pactContract;
  if (!contract) throw new Error("no pact contract is configured (network.pactContract / PACT_CONTRACT_ADDRESS), so no pact can be read");
  const client = config.publicClient ?? publicClientFor(config.network.chainId, config.network.rpcUrl);
  return {
    async getPact(id) {
      const p = await readOnChain(client, contract, id);
      if (!p) return null;
      return {
        state: p.state,
        buyer: p.buyer,
        seller: p.seller,
        cap: p.cap,
        allowedAmount: p.allowedAmount,
        paidToSeller: p.paidToSeller,
        returnedToBuyer: p.returnedToBuyer,
        openedAt: Number(p.openedAt),
        verdictDeadline: Number(p.verdictDeadline),
        settleDeadline: Number(p.settleDeadline),
        silence: p.silence,
        metered: p.meterKey !== "0x0000000000000000000000000000000000000000",
        verdictRecorded: p.envelopeHash !== "0x0000000000000000000000000000000000000000000000000000000000000000",
        verifier: p.verifier,
      };
    },
    async now() {
      return Number((await client.getBlock({ blockTag: "latest" })).timestamp);
    },
  };
}
