/**
 * Sends one contract call from the seller's (or its refunder's) wallet and waits for it to land. Used by the
 * hooks to call `AeacusRefundVault.refund` and `AeacusPact.settle` / `closeMeter` directly, paying their own gas.
 * Every call is simulated first, so a call that would revert costs nothing.
 */
import { revertErrorName } from "@aeacus/contracts-client";
import { createPublicClient, createWalletClient, http, type Abi, type Account, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import { defineEvmChain } from "@aeacus/contracts-client";

export interface SellerChain {
  publicClient: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
}

export interface SellerChainOptions {
  chainId: number;
  rpcUrl: string;
  /** The account that signs and pays: a viem local account, or `KmsSigner.toAccount()`. */
  account: Account;
  /** Talk to the chain through this instead of `http(rpcUrl)`. */
  transport?: Transport;
}

export function sellerChain(options: SellerChainOptions): SellerChain {
  const chain = defineEvmChain(options.chainId, options.rpcUrl);
  const transport = options.transport ?? http(options.rpcUrl);
  return {
    publicClient: createPublicClient({ chain, transport }) as PublicClient,
    wallet: createWalletClient({ chain, transport, account: options.account }),
  };
}

export interface SubmittedCall {
  txHash: Hex;
  blockNumber: bigint;
  /** Unix seconds of the block. */
  timestamp: number;
}

export class ChainSubmitError extends Error {
  constructor(
    message: string,
    public readonly txHash?: string,
    /** The contract's custom error, when the call reverted with one. */
    public readonly revert?: string,
  ) {
    super(message);
    this.name = "ChainSubmitError";
  }
}

export async function sendContractCall(chain: SellerChain, call: { address: string; abi: Abi; functionName: string; args: readonly unknown[] }): Promise<SubmittedCall> {
  let request;
  try {
    ({ request } = await chain.publicClient.simulateContract({ ...call, address: call.address as Hex, account: chain.wallet.account } as never));
  } catch (err) {
    const name = revertErrorName(err);
    throw new ChainSubmitError(`${call.functionName} would revert${name ? `: ${name}` : ""}`, undefined, name);
  }
  const txHash = await chain.wallet.writeContract(request as never);
  const receipt = await chain.publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw new ChainSubmitError(`${call.functionName} transaction ${txHash} reverted`, txHash);
  const block = await chain.publicClient.getBlock({ blockNumber: receipt.blockNumber });
  return { txHash, blockNumber: receipt.blockNumber, timestamp: Number(block.timestamp) };
}
