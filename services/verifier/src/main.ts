/** Verifier process entrypoint. Refuses to start, listing every problem, on incomplete configuration. ROADMAP V-10. */
import { loadVerifierConfig, VerifierConfigError } from "./config.ts";
import { startServer } from "./server.ts";

try {
  const config = loadVerifierConfig(process.env);
  await startServer(config);
  console.log(
    JSON.stringify({
      level: "info",
      msg: "verifier listening",
      port: config.port,
      verifier: config.signer.address,
      network: config.network,
      chainId: config.chainId,
      pactContract: config.pactContract,
      provider: config.provider,
      model: config.model,
      publicUrl: config.publicUrl,
      store: config.databaseUrl ? "postgres" : "memory",
    }),
  );
} catch (e) {
  // One line, never a stack trace or an ABI dump: the operator needs the reason.
  console.error(e instanceof VerifierConfigError ? e.message : `could not start: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
  process.exit(1);
}
