/**
 * `aeacus agent-topup <agent-address> <amount>`: sends USDC from a funder to an agent (ROADMAP K-12). The
 * funder's key comes from `FUNDER_PRIVATE_KEY`, never from the command line, so it stays out of shell history.
 */
import { topUp } from "@aeacus/agent";
import { toUnits } from "@aeacus/core";
import { privateKeyToAccount } from "viem/accounts";
import { isAddress, type Transport } from "viem";
import { cliNetwork, CliConfigError, keyFromEnv, NETWORK_ENV_HELP } from "../network.ts";

export interface AgentTopupCommandOptions {
  env?: NodeJS.ProcessEnv;
  transport?: Transport;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

const USAGE = `usage: aeacus agent-topup <agent-address> <amount-usdc>

Sends USDC from the funder (FUNDER_PRIVATE_KEY, which pays the gas) to the agent.

${NETWORK_ENV_HELP}
  FUNDER_PRIVATE_KEY        the funder's key (0x + 64 hex)`;

export async function agentTopup(args: string[], options?: AgentTopupCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;
  const env = options?.env ?? process.env;
  if (args.includes("--help") || args.includes("-h")) {
    log(USAGE);
    return;
  }
  const [agent, amount, ...rest] = args;
  if (!agent || !amount || rest.length) {
    errorLog(USAGE);
    process.exitCode = 2;
    return;
  }
  if (!isAddress(agent)) {
    errorLog(`✗ ${agent} is not an EVM address`);
    process.exitCode = 2;
    return;
  }
  try {
    toUnits(amount);
  } catch {
    errorLog(`✗ ${amount} is not a USDC amount (up to 6 decimals)`);
    process.exitCode = 2;
    return;
  }
  try {
    const network = cliNetwork(env, { pactContract: false });
    const funder = privateKeyToAccount(keyFromEnv(env, "FUNDER_PRIVATE_KEY"));
    const tx = await topUp(agent, amount, { network, funder, ...(options?.transport ? { transport: options.transport } : {}) });
    log("✓ Agent topped up");
    log(`  Agent:  ${agent}`);
    log(`  Amount: ${amount} USDC`);
    log(`  Tx:     ${tx}`);
  } catch (err) {
    errorLog(err instanceof CliConfigError ? `✗ ${err.message}` : `✗ top-up failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = err instanceof CliConfigError ? 2 : 1;
  }
}
