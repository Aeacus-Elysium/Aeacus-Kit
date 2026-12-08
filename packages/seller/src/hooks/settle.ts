/** Escrow: settle a pact once the verifier allowed it. ROADMAP K-07. */
import { settleTypedData, toUnits, type TypedDataSigner } from "@aeacus/core";
import { aeacusPactAbi } from "@aeacus/contracts-client";
import { submitPactCall, type PactSubmitOptions } from "@aeacus/contracts-client/submit";
import { sendContractCall, type SellerChain } from "../chain.ts";

export interface VerdictNotification {
  pactId: string;
  verdict: "allow" | "deny";
  /** Decimal USDC the verdict allows; the seller may settle for less, never more. */
  allowedAmount?: string;
}

export interface AutoSettleOptions {
  chainId: number;
  pactContract: string;
  /** Settle directly: the seller's own wallet sends `settle` and pays the gas. */
  chain?: SellerChain;
  /**
   * Settle through the facilitator's `/pact/submit`, which pays the gas. `signer` is the seller's payout key
   * (the pact's `seller`), which signs the `SettleAuthorization`.
   */
  facilitator?: Omit<PactSubmitOptions, "network"> & { network: string; signer: TypedDataSigner };
  /** How long the settle authorization stays valid. Default 600 s. */
  authorizationSeconds?: number;
  /** Unix seconds; default the system clock. */
  now?: () => number;
}

export interface AutoSettleResult {
  settled: boolean;
  txHash?: string;
  pactId: string;
  amount?: string;
}

/** On ALLOW, settles the pact for the allowed amount. Does nothing on DENY (the buyer is refunded by `release`). */
export async function handleAutoSettle(notification: VerdictNotification, options: AutoSettleOptions): Promise<AutoSettleResult> {
  const { pactId, verdict, allowedAmount } = notification;
  if (verdict !== "allow") return { settled: false, pactId };
  if (!allowedAmount) throw new Error("an ALLOW verdict needs allowedAmount");
  const actual = toUnits(allowedAmount);
  if (actual === 0n) return { settled: false, pactId, amount: "0" };

  if (options.chain) {
    const sent = await sendContractCall(options.chain, {
      address: options.pactContract,
      abi: aeacusPactAbi,
      functionName: "settle",
      args: [`0x${pactId}`, actual],
    });
    return { settled: true, txHash: sent.txHash, pactId, amount: allowedAmount };
  }
  if (!options.facilitator) throw new Error("auto-settle needs chain or facilitator options");
  const now = options.now?.() ?? Math.floor(Date.now() / 1000);
  const deadline = BigInt(now + (options.authorizationSeconds ?? 600));
  const { signer, ...submit } = options.facilitator;
  const signature = await signer.signTypedData(settleTypedData({ chainId: options.chainId, pactContract: options.pactContract }, pactId, actual, deadline));
  const sent = await submitPactCall({ function: "settleBySig", pactId, actual: actual.toString(), deadline: Number(deadline), signature }, submit);
  return { settled: true, txHash: sent.transaction, pactId, amount: allowedAmount };
}
