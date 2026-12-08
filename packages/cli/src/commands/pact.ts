/** `aeacus pact <pact-id>`: a pact's on-chain state, amounts, deadlines and whether it can be released. ROADMAP K-12. */
import { readPact, rpcPactReader, type PactChainReader } from "@aeacus/agent";
import { cliNetwork, CliConfigError, NETWORK_ENV_HELP } from "../network.ts";

export interface PactCommandOptions {
  env?: NodeJS.ProcessEnv;
  /** Replaces the RPC reader (tests). */
  reader?: PactChainReader;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

const iso = (t: number) => (t ? new Date(t * 1000).toISOString() : "—");

export async function pact(args: string[], options?: PactCommandOptions): Promise<void> {
  const log = options?.log ?? console.log;
  const errorLog = options?.error ?? console.error;
  const pactId = args[0];
  if (pactId === "--help" || pactId === "-h") {
    log(`usage: aeacus pact <pact-id>\n\nReads the pact from the configured pact contract.\n\n${NETWORK_ENV_HELP.replace(/\n {2}AEACUS_CONFIRM_REAL_FUNDS.*$/, "")}`);
    return;
  }
  if (!pactId || args.length > 1) {
    errorLog("usage: aeacus pact <pact-id>");
    process.exitCode = 2;
    return;
  }

  let reader = options?.reader;
  if (!reader) {
    try {
      // Reading spends nothing, so mainnet needs no confirmation here.
      const env = { ...(options?.env ?? process.env), AEACUS_CONFIRM_REAL_FUNDS: "true" };
      reader = rpcPactReader({ network: cliNetwork(env) });
    } catch (err) {
      errorLog(err instanceof CliConfigError ? `✗ ${err.message}` : String(err));
      process.exitCode = 2;
      return;
    }
  }

  let status;
  try {
    status = await readPact(reader, pactId);
  } catch (err) {
    // A failed read is reported as one: inventing a state would tell the caller where its money is.
    errorLog(`✗ could not read pact ${pactId}: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }
  if (!status.found) {
    errorLog(`✗ ${status.reason}`);
    process.exitCode = 1;
    return;
  }
  log(`Pact:      ${status.pactId}`);
  log(`State:     ${status.state} (${status.mode})`);
  log(`Buyer:     ${status.buyer}`);
  log(`Seller:    ${status.seller}`);
  log(`Amount:    ${status.cap} USDC`);
  if (status.mode === "escrow") {
    log(`Allowed:   ${status.allowedAmount} USDC`);
    log(`Verifier:  ${status.verifier}`);
    log(`Verdict by ${iso(status.verdictDeadline)}, settle by ${iso(status.settleDeadline)}; silence: ${status.silence ?? "none"}`);
  }
  log(`Paid out:  ${status.paidToSeller} USDC to the seller, ${status.returnedToBuyer} USDC back to the buyer`);
  log(`Opened:    ${iso(status.openedAt)}`);
  log(`Release:   ${status.release.now ? "possible now" : "not now"}: ${status.release.why}`);
}
