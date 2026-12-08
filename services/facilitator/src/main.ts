/** Facilitator process entrypoint. Refuses to start, listing every problem, on incomplete configuration. */
import { serve } from "@hono/node-server";
import { assertChainId, sameAddress } from "@aeacus/core";
import { aeacusPactAbi } from "@aeacus/contracts-client";
import { createFacilitatorApp, createFacilitatorContext } from "./app.ts";
import { FacilitatorConfigError, loadFacilitatorConfig } from "./config.ts";
import type { Hex } from "viem";

try {
  const config = loadFacilitatorConfig(process.env);
  await assertChainId(config.rpcUrl, config.chainId);
  // Refuse a contract address with no code, or one that pays in another token than USDC_ADDRESS.
  const { publicClient } = createFacilitatorContext({ config });
  const code = await publicClient.getCode({ address: config.pactContract as Hex });
  if (!code || code === "0x") throw new Error(`PACT_CONTRACT_ADDRESS ${config.pactContract} has no code on chain ${config.chainId}`);
  const token = await publicClient.readContract({ address: config.pactContract as Hex, abi: aeacusPactAbi, functionName: "token" });
  if (!sameAddress(token, config.usdc)) throw new Error(`the pact contract pays in ${token}, not USDC_ADDRESS ${config.usdc}`);
  const balance = await publicClient.getBalance({ address: config.relayer.address });
  if (balance === 0n) console.warn(JSON.stringify({ level: "warn", msg: "the relayer holds no gas token: every transaction will fail until it is funded", relayer: config.relayer.address }));

  const app = createFacilitatorApp({ config });
  serve({ fetch: app.fetch, port: config.port });
  console.log(
    JSON.stringify({
      level: "info",
      msg: "facilitator listening",
      port: config.port,
      network: config.network,
      chainId: config.chainId,
      pactContract: config.pactContract,
      relayer: config.relayer.address,
      apiKeys: config.apiKeys.length,
    }),
  );
} catch (e) {
  // One line, never a stack trace or an ABI dump: the operator needs the reason.
  const message = e instanceof FacilitatorConfigError ? e.message : `could not start: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`;
  console.error(message);
  process.exit(1);
}
