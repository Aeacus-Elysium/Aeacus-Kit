#!/usr/bin/env node
/** `aeacus <command>` (ROADMAP K-12). */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { verify } from "./commands/verify.ts";
import { pact } from "./commands/pact.ts";
import { envelope } from "./commands/envelope.ts";
import { agentCreate } from "./commands/agent-create.ts";
import { agentTopup } from "./commands/agent-topup.ts";
import { demo } from "./commands/demo.ts";
import { canary } from "./commands/canary.ts";
import { sellerPublish } from "./commands/seller-publish.ts";

export { verify, type VerifyCommandOptions } from "./commands/verify.ts";
export { pact, type PactCommandOptions } from "./commands/pact.ts";
export { envelope, checkEnvelope, verifierAddress, type EnvelopeCommandOptions, type EnvelopeCheckLine } from "./commands/envelope.ts";
export { agentCreate, type AgentCreateCommandOptions } from "./commands/agent-create.ts";
export { agentTopup, type AgentTopupCommandOptions } from "./commands/agent-topup.ts";
export { sellerPublish, type SellerPublishCommandOptions } from "./commands/seller-publish.ts";
export { canary, runCanary, canaryEnv, reportCanary, realCanaryDeps, CANARY_STAGES, CANARY_ENV_HELP, type CanaryResult, type CanaryDeps, type CanaryStage, type CanaryEnv, type CanaryCommandOptions } from "./commands/canary.ts";
export { demo, readOffer, checkReceipt, type DemoCommandOptions, type DemoOffer } from "./commands/demo.ts";
export { cliNetwork, keyFromEnv, CliConfigError, NETWORK_ENV_HELP } from "./network.ts";

export const VERSION = "0.3.0";

const commands: Record<string, (args: string[]) => Promise<void>> = {
  verify,
  envelope,
  pact,
  "agent-create": agentCreate,
  "agent-topup": agentTopup,
  "seller-publish": sellerPublish,
  demo,
  canary,
};

export function showHelp(): void {
  console.log(`Usage: aeacus <command> [options]

Commands:
  verify        Verify a signed verdict offline
  envelope      Load a verdict envelope and show the result of every check
  pact          Read a pact's on-chain state and whether it can be released
  agent-create  Create a new agent key (it needs USDC, never gas)
  agent-topup   Send USDC to an agent from a funder key
  seller-publish  Publish the seller's delivery key and challenge URL in the registry
  demo          Buy once from a pact-protected seller and check the receipt
  canary        Buy, publish evidence, get a verdict and report it (scheduled)

Commands that touch the chain read AEACUS_NETWORK, ELYSIUM_RPC_URL, USDC_ADDRESS and
PACT_CONTRACT_ADDRESS; Elysium mainnet also needs AEACUS_CONFIRM_REAL_FUNDS=true.

Options:
  --help, -h     Show help
  --version, -v  Show version number`);
}

export function showVersion(): void {
  console.log(VERSION);
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    const realEntry = realpathSync(process.argv[1]);
    const realUrl = pathToFileURL(realEntry).href;
    const currentUrl = import.meta.url;
    return currentUrl === realUrl || currentUrl.replace(/\.ts$/, ".js") === realUrl || realUrl.replace(/\.ts$/, ".js") === currentUrl;
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
}

if (isDirectExecution()) {
  const args = process.argv.slice(2);
  const [name, ...cmdArgs] = args;

  if (!name || name === "--help" || name === "-h" || name === "help") {
    showHelp();
    process.exit(0);
  }

  if (name === "--version" || name === "-v" || name === "version") {
    showVersion();
    process.exit(0);
  }

  const command = commands[name];
  if (!command) {
    console.error(`usage: aeacus <${Object.keys(commands).join("|")}> [...args]`);
    process.exit(2);
  }

  try {
    await command(cmdArgs);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    process.exit(1);
  }
}
