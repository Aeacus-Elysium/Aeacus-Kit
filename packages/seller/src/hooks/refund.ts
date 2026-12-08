/**
 * Exact-refund: refunds the buyer from the seller's `AeacusRefundVault` on DENY or partial delivery.
 * The vault pays only the buyer the pact contract recorded, only within the seller's refund window, and
 * never more in total than the buyer paid, so a refund can't be redirected or repeated.
 */
import { fromUnits, toUnits } from "@aeacus/core";
import { aeacusRefundVaultAbi } from "@aeacus/contracts-client";
import { sendContractCall, ChainSubmitError, type SellerChain, type SubmittedCall } from "../chain.ts";

export interface RefundNotification {
  pactId: string;
  /** The buyer, for logs; the vault pays the buyer on record whatever this says. */
  buyer?: string;
  /** Decimal USDC the buyer paid. */
  price: string;
  verdict: "allow" | "deny";
  /** Decimal USDC the verdict allows the seller to keep. */
  allowedAmount?: string;
}

/** The `AeacusRefundVault.refund` call, as sent on-chain. */
export interface RefundCall {
  refundVault: string;
  merchant: string;
  pactId: string;
  amount: bigint;
}

export interface RefundOptions {
  refundVault: string;
  /** The seller: the vault merchant whose float pays the refund. */
  merchant: string;
  /** Wallet of the merchant or its refunder (see `createRefundSigner`); pays the gas. */
  chain?: SellerChain;
  /** Replaces the chain submission, for tests or custom signing pipelines. */
  submit?: (call: RefundCall) => Promise<SubmittedCall>;
}

export interface RefundResult {
  /** True only when a refund transaction landed on-chain. */
  refunded: boolean;
  refundAmount: string;
  pactId: string;
  txHash?: string;
  /** Unix seconds of the refund's block. */
  timestamp?: number;
  error?: string;
}

const refunded = new Set<string>();

export function clearRefundedRefs(): void {
  refunded.clear();
}

/** price − allowedAmount, never negative; the whole price when nothing is allowed. */
export function calculateRefundAmount(price: string, allowedAmount?: string): string {
  const paid = toUnits(price);
  if (!allowedAmount) return fromUnits(paid);
  const allowed = toUnits(allowedAmount);
  return allowed >= paid ? "0" : fromUnits(paid - allowed);
}

export async function handleRefund(notification: RefundNotification, options: RefundOptions): Promise<RefundResult> {
  const { pactId, price, verdict, allowedAmount } = notification;
  const refundAmount = verdict === "deny" && !allowedAmount ? fromUnits(toUnits(price)) : calculateRefundAmount(price, allowedAmount);
  if (toUnits(refundAmount) === 0n) return { refunded: false, refundAmount: "0", pactId };

  const key = pactId.toLowerCase();
  if (refunded.has(key)) return { refunded: false, refundAmount, pactId, error: "AlreadyRefunded" };

  const submit =
    options.submit ??
    (options.chain
      ? (call: RefundCall) =>
          sendContractCall(options.chain!, {
            address: call.refundVault,
            abi: aeacusRefundVaultAbi,
            functionName: "refund",
            args: [call.merchant, `0x${call.pactId}`, call.amount],
          })
      : undefined);
  if (!submit) return { refunded: false, refundAmount, pactId, error: "not_submitted: no chain or submit configured" };

  try {
    const sent = await submit({ refundVault: options.refundVault, merchant: options.merchant, pactId, amount: toUnits(refundAmount) });
    refunded.add(key);
    return { refunded: true, refundAmount, pactId, txHash: sent.txHash, timestamp: sent.timestamp };
  } catch (err) {
    if (err instanceof ChainSubmitError && err.revert === "ExceedsPayment") refunded.add(key);
    return { refunded: false, refundAmount, pactId, error: err instanceof Error ? err.message : String(err) };
  }
}
