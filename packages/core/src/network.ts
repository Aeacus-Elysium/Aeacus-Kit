/**
 * Network configuration. Refuses to load when anything is missing or inconsistent, so a service can never
 * silently fall back to another network (ARCHITECTURE §12).
 */
import { EvmAddress } from "./schemas.ts";

export type NetworkName = "elysium" | "elysium-testnet" | "local";

/** Facts about the networks Aeacus knows. Nothing here is used as a default for a value that moves money. */
export const NETWORKS: Record<NetworkName, { chainId: number; label: string; real: boolean }> = {
  elysium: { chainId: 99901, label: "Elysium mainnet", real: true },
  "elysium-testnet": { chainId: 99801, label: "Elysium testnet", real: false },
  local: { chainId: 31337, label: "local development chain", real: false },
};

/** Canonical Uniswap Permit2, deployed on Elysium. */
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const;

/** Public facts about Elysium mainnet, for documentation and checks. Configure them explicitly. */
export const ELYSIUM_MAINNET = {
  chainId: 99901,
  rpcUrl: "https://rpc.elysium.kinetiq.xyz",
  /** Bridged USDC (6 decimals, EIP-2612 permit; no EIP-3009). */
  usdc: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
  permit2: PERMIT2_ADDRESS,
  gasToken: "HYPE",
} as const;

export interface NetworkConfig {
  network: NetworkName;
  chainId: number;
  rpcUrl: string;
  usdc: string;
  permit2: string;
  pactContract: string;
  receiptAnchor: string;
  refundVault?: string;
  sellerRegistry?: string;
  facilitatorUrl: string;
}

/** CAIP-2 id, as x402 names networks: `eip155:99901`. */
export function caip2(chainId: number): `eip155:${number}` {
  return `eip155:${chainId}`;
}

export function chainIdFromCaip2(network: string): number | null {
  const m = /^eip155:(\d+)$/.exec(network);
  return m ? Number(m[1]) : null;
}

export class NetworkConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid network configuration:\n- ${problems.join("\n- ")}`);
    this.name = "NetworkConfigError";
  }
}

function isUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Reads `AEACUS_NETWORK`, `ELYSIUM_RPC_URL`, `USDC_ADDRESS`, `PACT_CONTRACT_ADDRESS`, `RECEIPT_ANCHOR_ADDRESS`,
 * `FACILITATOR_URL`, and the optional `CHAIN_ID`, `PERMIT2_ADDRESS`, `REFUND_VAULT_ADDRESS` and
 * `SELLER_REGISTRY_ADDRESS`. Reports every problem at once. On Elysium mainnet it also requires
 * `AEACUS_CONFIRM_REAL_FUNDS=true`.
 */
export function loadNetworkConfig(env: NodeJS.ProcessEnv): NetworkConfig {
  const problems: string[] = [];
  const get = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is not set`);
    return value ?? "";
  };
  const optional = (name: string): string | undefined => env[name]?.trim() || undefined;

  const network = get("AEACUS_NETWORK");
  const rpcUrl = get("ELYSIUM_RPC_URL");
  const usdc = get("USDC_ADDRESS");
  const pactContract = get("PACT_CONTRACT_ADDRESS");
  const receiptAnchor = get("RECEIPT_ANCHOR_ADDRESS");
  const facilitatorUrl = get("FACILITATOR_URL");
  const permit2 = optional("PERMIT2_ADDRESS") ?? PERMIT2_ADDRESS;
  const refundVault = optional("REFUND_VAULT_ADDRESS");
  const sellerRegistry = optional("SELLER_REGISTRY_ADDRESS");

  const known = (NETWORKS as Record<string, (typeof NETWORKS)[NetworkName]>)[network];
  if (network && !known) problems.push(`AEACUS_NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}, got ${JSON.stringify(network)}`);
  let chainId = known?.chainId ?? 0;
  const chainIdEnv = optional("CHAIN_ID");
  if (chainIdEnv !== undefined) {
    if (!/^\d+$/.test(chainIdEnv)) problems.push("CHAIN_ID is not a number");
    else if (known && Number(chainIdEnv) !== known.chainId) problems.push(`CHAIN_ID ${chainIdEnv} does not match AEACUS_NETWORK=${network} (${known.chainId})`);
    else chainId = Number(chainIdEnv);
  }
  if (known?.real && env.AEACUS_CONFIRM_REAL_FUNDS !== "true") {
    problems.push(`AEACUS_CONFIRM_REAL_FUNDS must be "true" when running on ${known.label}`);
  }
  for (const [name, value] of [["ELYSIUM_RPC_URL", rpcUrl], ["FACILITATOR_URL", facilitatorUrl]] as const) {
    if (value && !isUrl(value)) problems.push(`${name} is not an http(s) URL`);
  }
  for (const [name, value] of [
    ["USDC_ADDRESS", usdc],
    ["PACT_CONTRACT_ADDRESS", pactContract],
    ["RECEIPT_ANCHOR_ADDRESS", receiptAnchor],
    ["PERMIT2_ADDRESS", permit2],
    ["REFUND_VAULT_ADDRESS", refundVault],
    ["SELLER_REGISTRY_ADDRESS", sellerRegistry],
  ] as const) {
    if (value && !EvmAddress.safeParse(value).success) problems.push(`${name} is not an EVM address`);
  }

  if (problems.length) throw new NetworkConfigError(problems);
  return {
    network: network as NetworkName,
    chainId,
    rpcUrl,
    usdc,
    permit2,
    pactContract,
    receiptAnchor,
    facilitatorUrl,
    ...(refundVault ? { refundVault } : {}),
    ...(sellerRegistry ? { sellerRegistry } : {}),
  };
}

/**
 * Asks the RPC which chain it serves and fails when it is not `config.chainId`, so a mainnet key is never
 * pointed at the wrong chain by a copied URL.
 */
export async function assertChainId(rpcUrl: string, expected: number, fetchImpl: typeof fetch = globalThis.fetch): Promise<void> {
  let res: Response;
  try {
    res = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(`could not reach ${rpcUrl}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const body = (await res.json().catch(() => ({}))) as { result?: string };
  if (!res.ok || typeof body.result !== "string") throw new Error(`could not read the chain id from ${rpcUrl}`);
  const actual = Number(BigInt(body.result));
  if (actual !== expected) throw new Error(`${rpcUrl} serves chain ${actual}, but the configuration says ${expected}`);
}
