/**
 * Escrow sellers are paid only when they settle an allowed pact before its settle deadline; after it, anyone can
 * release the whole escrow back to the buyer. This watcher does the settling: it follows the pact contract's
 * `VerdictRecorded` events, and for every ALLOW on one of this seller's pacts it settles the allowed amount
 * through the facilitator (`settleBySig`, the facilitator pays the gas), or from the seller's own wallet.
 *
 * Start it next to the paywall in every escrow seller. It keeps no state across restarts: on start it looks back
 * `lookbackBlocks` blocks (default 10 000), and a pact it has already settled reads `Settled` and is skipped.
 */
import { aeacusPactAbi, PactState, publicClientFor, readPact } from "@aeacus/contracts-client";
import { fromUnits, sameAddress, type TypedDataSigner } from "@aeacus/core";
import type { Hex, PublicClient } from "viem";
import type { SellerChain } from "../chain.ts";
import { handleAutoSettle, type AutoSettleResult } from "./settle.ts";

export interface AutoSettleWatcherOptions {
  /** The chain to watch: a viem public client, or `rpcUrl` (default: env `ELYSIUM_RPC_URL`). */
  publicClient?: PublicClient;
  rpcUrl?: string;
  chainId: number;
  pactContract: string;
  /** The seller whose pacts are settled (the pacts' `seller`). */
  sellerAddress: string;
  /** Settle through the facilitator: the seller's payout key signs the `SettleAuthorization`. */
  facilitator?: { facilitatorUrl: string; apiKey?: string; signer: TypedDataSigner; fetchImpl?: typeof fetch };
  /** Or settle from the seller's own wallet, which pays the gas. */
  chain?: SellerChain;
  /** How often to look for new verdicts. Default 15 000 ms. */
  pollIntervalMs?: number;
  /** How far back to look on start. Default 10 000 blocks. */
  lookbackBlocks?: bigint;
  /** Where to start instead (overrides `lookbackBlocks`). */
  fromBlock?: bigint;
  onSettled?: (result: AutoSettleResult) => void;
  onError?: (pactId: string, error: Error) => void;
}

export interface AutoSettleWatcher {
  /** Looks for new verdicts once and settles what it can. Called by the timer; tests call it directly. */
  tick(): Promise<AutoSettleResult[]>;
  stop(): void;
}

const verdictRecorded = aeacusPactAbi.find((x) => x.type === "event" && x.name === "VerdictRecorded")!;

export function watchAndSettle(options: AutoSettleWatcherOptions): AutoSettleWatcher {
  if (!options.facilitator && !options.chain) throw new Error("watchAndSettle needs facilitator or chain options");
  const rpcUrl = options.rpcUrl ?? process.env.ELYSIUM_RPC_URL;
  if (!options.publicClient && !rpcUrl) throw new Error("watchAndSettle needs publicClient or rpcUrl (ELYSIUM_RPC_URL)");
  const client = options.publicClient ?? publicClientFor(options.chainId, rpcUrl!);
  let cursor: bigint | undefined = options.fromBlock;
  /** Allowed pacts whose settle failed; retried every tick until they settle or their deadline passes. */
  const pending = new Set<string>();
  let stopped = false;
  let running: Promise<AutoSettleResult[]> | null = null;

  async function settleOne(pactId: string): Promise<AutoSettleResult | null> {
    const p = await readPact(client, options.pactContract, pactId);
    if (!p || !sameAddress(p.seller, options.sellerAddress) || p.state !== PactState.Allowed) return null;
    const block = await client.getBlock();
    if (block.timestamp > p.settleDeadline) return null; // too late: only `release` to the buyer remains
    const now = Number(block.timestamp);
    const result = await handleAutoSettle(
      { pactId, verdict: "allow", allowedAmount: fromUnits(p.allowedAmount) },
      {
        chainId: options.chainId,
        pactContract: options.pactContract,
        ...(options.chain ? { chain: options.chain } : {}),
        ...(options.facilitator
          ? {
              facilitator: {
                facilitatorUrl: options.facilitator.facilitatorUrl,
                network: `eip155:${options.chainId}`,
                signer: options.facilitator.signer,
                ...(options.facilitator.apiKey ? { apiKey: options.facilitator.apiKey } : {}),
                ...(options.facilitator.fetchImpl ? { fetchImpl: options.facilitator.fetchImpl } : {}),
              },
            }
          : {}),
        // The authorization's deadline counts from chain time, never past the pact's own settle deadline.
        now: () => now,
        authorizationSeconds: Math.max(1, Math.min(600, Number(p.settleDeadline) - now)),
      },
    );
    return result.settled ? result : null;
  }

  async function run(): Promise<AutoSettleResult[]> {
    const latest = await client.getBlockNumber();
    if (cursor === undefined) cursor = latest > (options.lookbackBlocks ?? 10_000n) ? latest - (options.lookbackBlocks ?? 10_000n) : 0n;
    if (cursor <= latest) {
      const logs = await client.getLogs({ address: options.pactContract as Hex, event: verdictRecorded as never, fromBlock: cursor, toBlock: latest });
      for (const log of logs) {
        const args = (log as unknown as { args: { pactId: Hex; verdict: number } }).args;
        if (Number(args.verdict) === 1) pending.add(args.pactId.slice(2).toLowerCase());
      }
      cursor = latest + 1n;
    }
    const settled: AutoSettleResult[] = [];
    for (const pactId of [...pending]) {
      try {
        const result = await settleOne(pactId);
        pending.delete(pactId); // settled, not ours, not allowed (any more) or too late: nothing left to do
        if (result) {
          settled.push(result);
          options.onSettled?.(result);
        }
      } catch (err) {
        options.onError?.(pactId, err instanceof Error ? err : new Error(String(err))); // kept for the next tick
      }
    }
    return settled;
  }

  const tick = (): Promise<AutoSettleResult[]> => {
    if (!running) running = run().finally(() => (running = null));
    return running;
  };

  const timer = setInterval(() => {
    if (!stopped) tick().catch((err) => options.onError?.("*", err instanceof Error ? err : new Error(String(err))));
  }, options.pollIntervalMs ?? 15_000);
  timer.unref?.();

  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
