/**
 * The local dress rehearsal for a deployment: `pnpm devnet` and the verifier service run as separate
 * processes (`node …`, exactly as an operator starts them), evidence is served over HTTP, and every
 * scenario in e2e/src/scenarios.ts runs against them. Needs `pnpm build` first (`pnpm e2e:devnet` does it).
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPublicClient, http, type Hex, type PublicClient } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { loadNetworkConfig } from "@aeacus/core";
import { runScenarios } from "../src/scenarios.ts";
import { parseEnv, start, type Started } from "../src/processes.ts";

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

let devnet: Started;
let verifier: Started;
let bucket: Server;
const files = new Map<string, Uint8Array>();
let env: Record<string, string>;

beforeAll(async () => {
  devnet = await start(["packages/testing/src/devnet-cli.ts", "--rpc-port", "0", "--facilitator-port", "0"], {}, /AGENT_PRIVATE_KEY=0x[0-9a-f]{64}/);
  env = parseEnv(devnet.output());

  bucket = createServer((req, res) => {
    const bytes = files.get((req.url ?? "/").slice(1));
    if (!bytes) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from(bytes));
  });
  await new Promise<void>((r) => bucket.listen(0, "127.0.0.1", r));
  const bucketUrl = `http://127.0.0.1:${(bucket.address() as AddressInfo).port}/`;

  const port = await freePort();
  verifier = await start(["services/verifier/src/main.ts"], {
    ...env,
    VERIFIER_PORT: String(port),
    PORT: String(port),
    VERIFIER_PROVIDER: "openai",
    VERIFIER_MODEL: "unused-json-schema-needs-no-model",
    VERIFIER_LLM_API_KEY: "unused",
    EVIDENCE_BUCKET_URL: bucketUrl,
    VERIFIER_PUBLIC_URL: "http://127.0.0.1",
    NODE_ENV: "development",
  }, /"verifier listening"/);
  env.EVIDENCE_BUCKET_URL = bucketUrl;
}, 120_000);

afterAll(async () => {
  await verifier?.stop();
  await devnet?.stop();
  await new Promise<void>((r) => (bucket ? bucket.close(() => r()) : r()));
});

it("every scenario, against the devnet and verifier processes", async () => {
  const listening = /"verifier listening".*"port":(\d+)/.exec(verifier.output());
  const verifierUrl = `http://127.0.0.1:${listening![1]}`;
  const network = loadNetworkConfig(env);
  const publicClient = createPublicClient({ transport: http(network.rpcUrl) }) as PublicClient;
  const rpc = (method: string, params: unknown[]) => publicClient.request({ method, params } as never);

  const results = await runScenarios({
    network,
    publicClient,
    verifierUrl,
    verifierAddress: env.VERIFIER_ADDRESS as Hex,
    buyerKey: env.AGENT_PRIVATE_KEY as Hex,
    sellerKey: env.SELLER_PRIVATE_KEY as Hex,
    deliveryKey: (env.SELLER_DELIVERY_KEY ?? generatePrivateKey()) as Hex,
    publishEvidence: async (bytes) => {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      files.set(sha256, bytes);
      return { uri: `${env.EVIDENCE_BUCKET_URL}${sha256}`, sha256 };
    },
    advance: async (seconds) => {
      await rpc("evm_increaseTime", [seconds]);
      await rpc("evm_mine", []);
    },
    log: (m) => console.error(`e2e:devnet ${m}`),
  });
  expect(results.map((r) => r.name)).toEqual(["exact-allow", "exact-refund", "escrow-allow", "escrow-deny", "escrow-silence"]);
}, 300_000);
