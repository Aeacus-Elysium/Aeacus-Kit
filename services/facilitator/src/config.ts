/**
 * Facilitator configuration. Refuses to start, listing every problem, when anything is missing: there is no
 * default chain, contract, token or relayer key.
 */
import { accountFromKey, EvmAddress, NETWORKS, PERMIT2_ADDRESS, type NetworkName } from "@aeacus/core";
import type { LocalAccount } from "viem";

export interface FacilitatorConfig {
  network: NetworkName;
  chainId: number;
  rpcUrl: string;
  usdc: string;
  permit2: string;
  pactContract: string;
  /** Pays the gas (HYPE on Elysium) for every transaction it sends. Never a party to a pact. */
  relayer: LocalAccount;
  /** When set, `/verify`, `/settle` and `/pact/submit` need `Authorization: Bearer <one of these>`. */
  apiKeys: string[];
  /** Tolerance, in seconds, between the deadlines a buyer signed and the ones the seller asked for. */
  deadlineSlackSeconds: number;
  /** Most `/pact/submit` calls accepted per minute (all callers together). */
  submitsPerMinute: number;
  port: number;
}

export class FacilitatorConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid facilitator configuration:\n- ${problems.join("\n- ")}`);
    this.name = "FacilitatorConfigError";
    this.problems = problems;
  }
}

function int(value: string | undefined, fallback: number, name: string, problems: string[]): number {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value.trim())) {
    problems.push(`${name} must be a whole number`);
    return fallback;
  }
  return Number(value.trim());
}

export function loadFacilitatorConfig(env: NodeJS.ProcessEnv): FacilitatorConfig {
  const problems: string[] = [];
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) problems.push(`${name} is not set`);
    return v ?? "";
  };
  const network = need("AEACUS_NETWORK");
  const known = (NETWORKS as Record<string, (typeof NETWORKS)[NetworkName]>)[network];
  if (network && !known) problems.push(`AEACUS_NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}`);
  if (known?.real && env.AEACUS_CONFIRM_REAL_FUNDS !== "true") {
    problems.push(`AEACUS_CONFIRM_REAL_FUNDS must be "true" when running on ${known.label}`);
  }
  const rpcUrl = need("ELYSIUM_RPC_URL");
  const usdc = need("USDC_ADDRESS");
  const pactContract = need("PACT_CONTRACT_ADDRESS");
  const permit2 = env.PERMIT2_ADDRESS?.trim() || PERMIT2_ADDRESS;
  for (const [name, value] of [["USDC_ADDRESS", usdc], ["PACT_CONTRACT_ADDRESS", pactContract], ["PERMIT2_ADDRESS", permit2]] as const) {
    if (value && !EvmAddress.safeParse(value).success) problems.push(`${name} is not an EVM address`);
  }
  let relayer: LocalAccount | undefined;
  const key = need("FACILITATOR_PRIVATE_KEY");
  if (key) {
    try {
      relayer = accountFromKey(key);
    } catch {
      problems.push("FACILITATOR_PRIVATE_KEY is not a 32-byte hex private key");
    }
  }
  const apiKeys = (env.FACILITATOR_API_KEYS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  // On real funds an open facilitator lets anyone spend its gas; running one open must be a decision.
  if (known?.real && apiKeys.length === 0 && env.FACILITATOR_ALLOW_OPEN !== "true") {
    problems.push(`FACILITATOR_API_KEYS is empty: set it on ${known.label} (or FACILITATOR_ALLOW_OPEN=true to run open on purpose)`);
  }
  const deadlineSlackSeconds = int(env.FACILITATOR_DEADLINE_SLACK_SECONDS, 120, "FACILITATOR_DEADLINE_SLACK_SECONDS", problems);
  const submitsPerMinute = int(env.FACILITATOR_SUBMITS_PER_MINUTE, 120, "FACILITATOR_SUBMITS_PER_MINUTE", problems);
  const port = int(env.FACILITATOR_PORT?.trim() || env.PORT, 4020, "FACILITATOR_PORT", problems);

  if (problems.length) throw new FacilitatorConfigError(problems);
  return {
    network: network as NetworkName,
    chainId: known!.chainId,
    rpcUrl,
    usdc,
    permit2,
    pactContract,
    relayer: relayer!,
    apiKeys,
    deadlineSlackSeconds,
    submitsPerMinute,
    port,
  };
}
