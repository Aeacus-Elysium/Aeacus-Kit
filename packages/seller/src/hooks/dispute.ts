/** Dispute → refund from the seller's vault, with the `refunded` receipt leaf for the certificate. ROADMAP P7-06. */
import { receiptLeaf, toUnits } from "@aeacus/core";
import { handleRefund, type RefundOptions } from "./refund.ts";

export interface DisputeNotification {
  pactId: string;
  buyer?: string;
  price: string;
  verdict: "allow" | "deny";
  allowedAmount?: string;
  envelopeHash?: string;
}

export interface DisputeRefundResult {
  refunded: boolean;
  refundAmount: string;
  /** The `refunded` receipt leaf, when a refund landed: anchor it with the pact's other receipts. */
  receiptLeaf?: string;
  txHash?: string;
  error?: string;
}

export async function handleDisputeRefund(notification: DisputeNotification, options: RefundOptions): Promise<DisputeRefundResult> {
  const res = await handleRefund(notification, options);
  if (!res.refunded) return { refunded: false, refundAmount: res.refundAmount, ...(res.error ? { error: res.error } : {}) };

  // The leaf is stamped with the refund's own block time, which only the chain knows.
  const timestamp = res.timestamp ?? Math.floor(Date.now() / 1000);
  const leaf = receiptLeaf({
    pactId: notification.pactId,
    transition: "refunded",
    toSeller: 0n,
    toBuyer: toUnits(res.refundAmount),
    envelopeHash: notification.envelopeHash ?? null,
    timestamp,
  });
  return { refunded: true, refundAmount: res.refundAmount, receiptLeaf: leaf, ...(res.txHash ? { txHash: res.txHash } : {}) };
}
