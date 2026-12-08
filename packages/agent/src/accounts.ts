/**
 * Agent accounts (ADR-006). An agent is a fresh secp256k1 key funded with USDC. It needs no HYPE: every
 * payment is a signature the facilitator submits and pays the gas for. ROADMAP K-10.
 */
import { fromUnits, generatePrivateKey, privateKeyToAccount, toUnits, type NetworkConfig } from "@aeacus/core";
import { defineEvmChain, erc20Abi } from "@aeacus/contracts-client";
import { createPublicClient, createWalletClient, http, type Account, type Hex, type Transport } from "viem";

export interface CreateAgentResult {
  address: Hex;
  /** The agent's private key. Store it as a secret; it is shown once. */
  privateKey: Hex;
}

/** A new agent key. Fund it with `topUp`. */
export function createAgentAccount(): CreateAgentResult {
  const privateKey = generatePrivateKey();
  return { address: privateKeyToAccount(privateKey).address, privateKey };
}

export interface TopUpOptions {
  network: Pick<NetworkConfig, "chainId" | "rpcUrl" | "usdc">;
  /** The funder's account (a local key or `KmsSigner.toAccount()`); pays the USDC and the gas. */
  funder: Account;
  transport?: Transport;
}

/** Sends `amount` USDC from the funder to the agent and waits for it to land. Returns the transaction hash. */
export async function topUp(agent: string, amount: string, options: TopUpOptions): Promise<Hex> {
  const chain = defineEvmChain(options.network.chainId, options.network.rpcUrl);
  const transport = options.transport ?? http(options.network.rpcUrl);
  const wallet = createWalletClient({ chain, transport, account: options.funder });
  const client = createPublicClient({ chain, transport });
  const value = toUnits(amount);
  if (value === 0n) throw new Error("amount must be positive");
  // Say plainly what is missing, before the node answers with a raw RPC error.
  const funder = options.funder.address;
  const [usdc, gas] = await Promise.all([
    client.readContract({ address: options.network.usdc as Hex, abi: erc20Abi, functionName: "balanceOf", args: [funder] }),
    client.getBalance({ address: funder }),
  ]);
  if (usdc < value) throw new Error(`the funder ${funder} holds ${fromUnits(usdc)} USDC, less than the ${amount} to send`);
  if (gas === 0n) throw new Error(`the funder ${funder} holds no gas token (HYPE on Elysium) to pay for the transfer`);
  const { request } = await client.simulateContract({ address: options.network.usdc as Hex, abi: erc20Abi, functionName: "transfer", args: [agent as Hex, value], account: options.funder });
  const hash = await wallet.writeContract(request);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`top-up ${hash} reverted`);
  return hash;
}
