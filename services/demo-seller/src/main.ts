/**
 * Runs the demo seller as a long-lived server: `PORT=4100 node services/demo-seller/src/main.ts` (after
 * `pnpm build`). It refuses to start unless the RPC serves the configured chain and the pact contract pays
 * in the configured USDC and trusts the configured verifier.
 */
import { serve } from "@hono/node-server";
import { runStartupChecks } from "@aeacus/seller";
import { createDemoSeller } from "./app.ts";

const port = Number(process.env.PORT ?? 4100);
try {
  await runStartupChecks();
} catch (e) {
  console.error(`Not starting: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
serve({ fetch: createDemoSeller().fetch, port }, () => {
  console.log(`demo seller on http://localhost:${port}`);
});
