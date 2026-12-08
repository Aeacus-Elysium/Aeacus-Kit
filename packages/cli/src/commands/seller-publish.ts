/**
 * `aeacus seller-publish [--delivery-address 0x…] [--challenge-url https://…]`: publishes, from the seller's own
 * address, what the verifier reads about it in `AeacusSellerRegistry`: the key that signs its delivery receipts
 * and the endpoint that answers non-delivery challenges (ADR-019, ADR-025). Only the seller can set its own
 * entries, so the transaction is sent from `SELLER_PRIVATE_KEY`, which pays the gas.
 *
 * Without `--delivery-address`, the address of `SELLER_DELIVERY_KEY` is published, so the key never has to be
 * typed. Entries that already hold the wanted value are not sent again. Every entry is read back afterwards.
 */
import { defineEvmChain, readSellerProfile, aeacusSellerRegistryAbi } from "@aeacus/contracts-client";
import { createPublicClient, createWalletClient, http, isAddress, isAddressEqual, type Hex, type PublicClient, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { cliNetwork, CliConfigError, keyFromEnv, NETWORK_ENV_HELP } from "../network.ts";

export interface SellerPublishCommandOptions {
  env?: NodeJS.ProcessEnv;
  transport?: Transport;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

const USAGE = `usage: aeacus seller-publish [--delivery-address <0x…>] [--challenge-url <https://…>]

Publishes the seller's delivery key (and, with --challenge-url, its non-delivery challenge endpoint) in
AeacusSellerRegistry, from the seller's own address. The verifier only accepts delivery receipts signed by
the seller address itself or by the key published here.

${NETWORK_ENV_HELP}
  SELLER_REGISTRY_ADDRESS   the AeacusSellerRegistry deployment
  SELLER_PRIVATE_KEY        the seller's key (it sends the transaction and pays the gas)
  SELLER_DELIVERY_KEY       the key that signs receipts; its address is published unless --delivery-address is given`;

/** What the verifier accepts for a challenge URL (services/verifier/src/non-delivery.ts): https on a public host name. */
function challengeUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "is not a URL";
  }
  if (url.protocol !== "https:") return "must be https";
  if (url.username || url.password) return "must not carry credentials";
  const host = url.hostname.toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) {
    return "must be on a public host name";
  }
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return "must be a host name, not an IP address";
  return null;
}

function flag(args: string[], name: string): string | undefined | null {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  return value && !value.startsWith("--") ? value : null;
}

export async function sellerPublish(args: string[], options?: SellerPublishCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;
  const env = options?.env ?? process.env;
  if (args.includes("--help") || args.includes("-h")) {
    log(USAGE);
    return;
  }
  const known = new Set(["--delivery-address", "--challenge-url"]);
  for (let i = 0; i < args.length; i += 2) {
    if (!known.has(args[i]!)) {
      errorLog(`✗ unknown argument ${args[i]}\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
  }
  const deliveryArg = flag(args, "--delivery-address");
  const challengeUrl = flag(args, "--challenge-url");
  if (deliveryArg === null || challengeUrl === null) {
    errorLog(`✗ ${deliveryArg === null ? "--delivery-address" : "--challenge-url"} needs a value\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (deliveryArg !== undefined && !isAddress(deliveryArg)) {
    errorLog(`✗ --delivery-address ${deliveryArg} is not an EVM address`);
    process.exitCode = 2;
    return;
  }
  if (challengeUrl !== undefined) {
    const problem = challengeUrlProblem(challengeUrl);
    if (problem) {
      errorLog(`✗ --challenge-url ${problem}: the verifier would never call it`);
      process.exitCode = 2;
      return;
    }
  }

  try {
    const network = cliNetwork(env, { pactContract: false });
    const registry = env.SELLER_REGISTRY_ADDRESS?.trim();
    if (!registry) throw new CliConfigError(["SELLER_REGISTRY_ADDRESS is not set"]);
    if (!isAddress(registry)) throw new CliConfigError(["SELLER_REGISTRY_ADDRESS is not an EVM address (0x + 40 hex)"]);
    const seller = privateKeyToAccount(keyFromEnv(env, "SELLER_PRIVATE_KEY"));
    const deliveryAddress = (deliveryArg ?? privateKeyToAccount(keyFromEnv(env, "SELLER_DELIVERY_KEY")).address) as Hex;

    const chain = defineEvmChain(network.chainId, network.rpcUrl);
    const transport = options?.transport ?? http(network.rpcUrl);
    const client = createPublicClient({ chain, transport }) as PublicClient;
    const wallet = createWalletClient({ chain, transport, account: seller });

    const chainId = await client.getChainId();
    if (chainId !== network.chainId) throw new Error(`the RPC serves chain ${chainId}, but AEACUS_NETWORK=${network.network} is chain ${network.chainId}`);
    const code = await client.getCode({ address: registry });
    if (!code || code === "0x") throw new Error(`no contract at SELLER_REGISTRY_ADDRESS ${registry} on chain ${chainId}`);

    const before = await readSellerProfile(client, registry, seller.address);
    const calls: { functionName: "setDeliveryKey" | "setChallengeUrl"; arg: string }[] = [];
    if (!isAddressEqual(before.deliveryKey, deliveryAddress)) calls.push({ functionName: "setDeliveryKey", arg: deliveryAddress });
    if (challengeUrl !== undefined && before.challengeUrl !== challengeUrl) calls.push({ functionName: "setChallengeUrl", arg: challengeUrl });

    if (calls.length > 0 && (await client.getBalance({ address: seller.address })) === 0n) {
      throw new Error(`the seller ${seller.address} holds no gas token (HYPE on Elysium) to send the transaction`);
    }
    const txs: string[] = [];
    for (const call of calls) {
      const hash = await wallet.writeContract({ address: registry, abi: aeacusSellerRegistryAbi, functionName: call.functionName, args: [call.arg as never] });
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error(`${call.functionName} transaction ${hash} reverted`);
      txs.push(`${call.functionName} ${hash}`);
    }

    const after = await readSellerProfile(client, registry, seller.address);
    if (!isAddressEqual(after.deliveryKey, deliveryAddress)) throw new Error(`the registry still publishes ${after.deliveryKey} as the delivery key`);
    if (challengeUrl !== undefined && after.challengeUrl !== challengeUrl) throw new Error("the registry did not store the challenge URL");

    log(calls.length ? "✓ Seller profile published" : "✓ Seller profile already up to date");
    log(`  Seller:        ${seller.address}`);
    log(`  Delivery key:  ${after.deliveryKey}`);
    log(`  Challenge URL: ${after.challengeUrl || "(none)"}`);
    for (const tx of txs) log(`  Tx:            ${tx}`);
  } catch (err) {
    errorLog(err instanceof CliConfigError ? `✗ ${err.message}` : `✗ publish failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = err instanceof CliConfigError ? 2 : 1;
  }
}
