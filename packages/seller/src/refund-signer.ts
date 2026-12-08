/**
 * A refund-only key. The seller's vault names it as its `refunder` (`setRefundPolicy`), and the vault lets
 * it do exactly one thing: refund the buyer of one of this merchant's recorded payments, within the window,
 * up to what was paid. This wrapper adds a second line of defense off-chain: it signs only transactions to
 * the configured vault that call `refund`, and nothing else (no messages, no typed data, no transfers).
 */
import { aeacusRefundVaultAbi } from "@aeacus/contracts-client";
import { accountFromKey } from "@aeacus/core";
import { decodeFunctionData, isAddressEqual, type Account, type Hex } from "viem";
import { toAccount } from "viem/accounts";

export interface RefundSigner {
  address: Hex;
  /** A viem account for a wallet client; it refuses every transaction but a vault `refund`. */
  account: Account;
}

export function createRefundSigner(privateKey: string, refundVault: string): RefundSigner {
  const inner = accountFromKey(privateKey);
  const vault = refundVault as Hex;
  const account = toAccount({
    address: inner.address,
    async signMessage() {
      throw new Error("refund signer: signing messages is not allowed");
    },
    async signTypedData() {
      throw new Error("refund signer: signing typed data is not allowed");
    },
    async signTransaction(tx, options) {
      if (!tx.to || !isAddressEqual(tx.to, vault)) throw new Error(`refund signer: transactions may only go to the refund vault ${vault}`);
      if (tx.value && tx.value > 0n) throw new Error("refund signer: transactions may not send value");
      if (tx.authorizationList?.length) throw new Error("refund signer: delegations are not allowed");
      let fn: string;
      try {
        fn = decodeFunctionData({ abi: aeacusRefundVaultAbi, data: tx.data ?? "0x" }).functionName;
      } catch {
        throw new Error("refund signer: transaction data is not a refund vault call");
      }
      if (fn !== "refund") throw new Error(`refund signer: function '${fn}' is not 'refund'`);
      return inner.signTransaction(tx, options);
    },
  });
  return { address: inner.address, account };
}
