/**
 * `aeacus agent-create`: a new agent key (ROADMAP K-12). Fund it with USDC (`aeacus agent-topup`); it needs
 * no HYPE, because every payment is a signature the facilitator submits and pays the gas for.
 */
import { createAgentAccount } from "@aeacus/agent";

export interface AgentCreateCommandOptions {
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

export async function agentCreate(args: string[], options?: AgentCreateCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;
  if (args.includes("--help") || args.includes("-h")) {
    log("usage: aeacus agent-create\n\nPrints a new agent address and its private key. Store the key as a secret: it is shown once.");
    return;
  }
  if (args.length) {
    errorLog("usage: aeacus agent-create");
    process.exitCode = 2;
    return;
  }
  const { address, privateKey } = createAgentAccount();
  log("✓ Agent key created");
  log(`  Address:     ${address}`);
  log(`  Private key: ${privateKey}`);
  log("  Store the private key as a secret (AGENT_PRIVATE_KEY); it is not saved anywhere.");
  log("  Fund the address with USDC (aeacus agent-topup). It needs no HYPE: the facilitator pays the gas.");
}
