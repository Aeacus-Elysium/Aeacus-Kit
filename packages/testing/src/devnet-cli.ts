/**
 * `pnpm devnet`: a local Elysium-like network for trying Aeacus by hand. It runs the Aeacus contracts on an
 * in-process EVM (chain id 31337), a 6-decimal USDC with permits, Permit2 at its canonical address, and the
 * real facilitator, then prints the environment a seller, an agent or the CLI needs, with funded keys.
 *
 *   pnpm devnet [--rpc-port 8545] [--facilitator-port 4021]
 *
 * The keys it prints exist only on this chain and die with it. Ctrl-C stops everything.
 */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { aeacusSellerRegistryAbi } from "@aeacus/contracts-client";
import { startLocalStack } from "./stack.ts";

function flag(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const n = Number(process.argv[i + 1]);
  if (!Number.isInteger(n) || n < 0 || n > 65_535) throw new Error(`--${name} needs a port number`);
  return n;
}

const rpcPort = flag("rpc-port", 8545);
const facilitatorPort = flag("facilitator-port", 4021);
const stack = await startLocalStack({ facilitatorPort });
const rpc = await stack.chain.serve(rpcPort);

// The seller holds gas for its own transactions and 100 USDC for a refund float.
const seller = await stack.chain.newAccount("100");
const deliveryKey = generatePrivateKey();
// Publish the seller's delivery key, as a real seller does, so the verifier accepts its receipts.
const registered = await stack.chain.walletFor(seller.account).writeContract({
  address: stack.chain.addresses.sellerRegistry,
  abi: aeacusSellerRegistryAbi,
  functionName: "setDeliveryKey",
  args: [privateKeyToAccount(deliveryKey).address],
});
await stack.chain.publicClient.waitForTransactionReceipt({ hash: registered });
const agentKey = generatePrivateKey();
const agent = privateKeyToAccount(agentKey).address;
await stack.chain.mintUsdc(agent, "100");

const env = {
  ...stack.env(rpc.url),
  CHAIN_ID: String(stack.chain.chainId),
  VERIFIER_PRIVATE_KEY: stack.chain.verifierKey,
  SELLER_ADDRESS: seller.account.address,
  SELLER_PRIVATE_KEY: seller.key,
  SELLER_DELIVERY_KEY: deliveryKey,
  AGENT_PRIVATE_KEY: agentKey,
};

console.log(`Aeacus devnet: chain ${stack.chain.chainId} at ${rpc.url}, facilitator at ${stack.facilitatorUrl}`);
console.log(`Agent ${agent} holds 100 USDC and no gas; seller ${seller.account.address} holds gas and 100 USDC and has published its delivery key.`);
console.log("These keys exist only on this local chain.\n");
for (const [k, v] of Object.entries(env)) console.log(`${k}=${v}`);

const stop = async () => {
  await rpc.close();
  await stack.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
