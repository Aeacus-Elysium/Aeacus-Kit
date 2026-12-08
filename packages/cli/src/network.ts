/**
 * The chain a CLI command acts on, from the environment. Nothing that moves money has a default: the pact
 * contract and USDC come from your configuration, never from a seller's 402, and Elysium mainnet needs
 * `AEACUS_CONFIRM_REAL_FUNDS=true`.
 */
import { EvmAddress, NETWORKS, PERMIT2_ADDRESS, type NetworkConfig, type NetworkName } from "@aeacus/core";

export const NETWORK_ENV_HELP = `Environment:
  AEACUS_NETWORK            elysium | elysium-testnet | local
  ELYSIUM_RPC_URL           JSON-RPC of that chain (mainnet: https://rpc.elysium.kinetiq.xyz)
  USDC_ADDRESS              the USDC token (mainnet: 0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65)
  PACT_CONTRACT_ADDRESS     the AeacusPact deployment you trust
  CHAIN_ID                  required for AEACUS_NETWORK=local unless it is 31337
  AEACUS_CONFIRM_REAL_FUNDS must be "true" on Elysium mainnet`;

export class CliConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`configuration problems:\n- ${problems.join("\n- ")}`);
    this.name = "CliConfigError";
  }
}

/** Reads the network a command needs. Throws `CliConfigError` listing every problem. */
export function cliNetwork(env: NodeJS.ProcessEnv, needs: { pactContract?: boolean } = { pactContract: true }): NetworkConfig {
  const problems: string[] = [];
  const get = (name: string) => env[name]?.trim() ?? "";
  const network = get("AEACUS_NETWORK");
  const known = (NETWORKS as Record<string, (typeof NETWORKS)[NetworkName]>)[network];
  if (!network) problems.push("AEACUS_NETWORK is not set");
  else if (!known) problems.push(`AEACUS_NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}`);
  let chainId = known?.chainId ?? 0;
  const chainIdEnv = get("CHAIN_ID");
  if (chainIdEnv) {
    if (!/^\d+$/.test(chainIdEnv)) problems.push("CHAIN_ID is not a number");
    else if (known && network !== "local" && Number(chainIdEnv) !== known.chainId) problems.push(`CHAIN_ID ${chainIdEnv} does not match AEACUS_NETWORK=${network}`);
    else chainId = Number(chainIdEnv);
  }
  if (known?.real && get("AEACUS_CONFIRM_REAL_FUNDS") !== "true") problems.push(`AEACUS_CONFIRM_REAL_FUNDS must be "true" to spend real funds on ${known.label}`);
  const rpcUrl = get("ELYSIUM_RPC_URL");
  if (!rpcUrl) problems.push("ELYSIUM_RPC_URL is not set");
  else if (!/^https?:\/\//.test(rpcUrl)) problems.push("ELYSIUM_RPC_URL is not an http(s) URL");
  const address = (name: string, required: boolean) => {
    const v = get(name);
    if (!v) {
      if (required) problems.push(`${name} is not set`);
      return "";
    }
    if (!EvmAddress.safeParse(v).success) problems.push(`${name} is not an EVM address (0x + 40 hex)`);
    return v;
  };
  const usdc = address("USDC_ADDRESS", true);
  const pactContract = address("PACT_CONTRACT_ADDRESS", needs.pactContract ?? true);
  const permit2 = address("PERMIT2_ADDRESS", false) || PERMIT2_ADDRESS;
  if (problems.length) throw new CliConfigError(problems);
  return {
    network: network as NetworkName,
    chainId,
    rpcUrl,
    usdc,
    permit2,
    pactContract,
    receiptAnchor: get("RECEIPT_ANCHOR_ADDRESS"),
    facilitatorUrl: get("FACILITATOR_URL"),
    ...(get("REFUND_VAULT_ADDRESS") ? { refundVault: get("REFUND_VAULT_ADDRESS") } : {}),
    ...(get("SELLER_REGISTRY_ADDRESS") ? { sellerRegistry: get("SELLER_REGISTRY_ADDRESS") } : {}),
  };
}

/** A private key from the environment variable `name`: 0x + 64 hex (the 0x is optional). */
export function keyFromEnv(env: NodeJS.ProcessEnv, name: string): `0x${string}` {
  const raw = env[name]?.trim();
  if (!raw) throw new CliConfigError([`${name} is not set`]);
  const hex = raw.replace(/^0x/, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new CliConfigError([`${name} is not a private key (0x + 64 hex)`]);
  return `0x${hex}`;
}
