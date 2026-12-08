/**
 * `pnpm demo`: Aeacus end to end on your machine, narrated, in about a minute.
 *
 * It starts the same processes an operator runs — a local Elysium-like chain with the Aeacus contracts and the
 * facilitator (`pnpm devnet`), and the verifier service — plus a small weather seller, then lets an AI agent buy
 * from that seller three times through the public agent API (`readOffer` → `agent.buy` → `agent.await`):
 *
 *   1. escrow, good delivery    the payment is held; the verifier says ALLOW; the seller is paid
 *   2. escrow, broken delivery  the payment is held; the verifier says DENY; the buyer gets it all back
 *   3. instant pay, broken      the seller is paid at once; DENY; the agent claims a refund from the seller's vault
 *
 * The agent holds USDC and no gas: the facilitator pays every transaction. Conditions are JSON schemas, which the
 * verifier decides without a model, so the demo needs no API keys and touches no real network.
 *
 *   pnpm demo            run all three
 *   pnpm demo --step     pause before each story (for presenting)
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline/promises";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { createPublicClient, http, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createAeacus, readOffer, type Aeacus, type Pact } from "@aeacus/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair } from "@aeacus/adapters";
import { fromUnits, loadNetworkConfig, type NetworkConfig } from "@aeacus/core";
import { erc20Abi } from "@aeacus/contracts-client";
import { pactHono, refundClaimHandlerHono, sellerChain, watchAndSettle, type PactRouteOptions, type SellerConfig } from "@aeacus/seller";
import { prepare } from "../src/scenarios.ts";
import { parseEnv, start, type Started } from "../src/processes.ts";

const STEP = process.argv.includes("--step");
const tty = process.stdout.isTTY;
const paint = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = paint(1);
const dim = paint(2);
const green = paint(32);
const red = paint(31);
const cyan = paint(36);
const yellow = paint(33);
const say = (s = "") => console.log(s);
const short = (h: string | undefined) => (h ? `${h.slice(0, 10)}…${h.slice(-6)}` : "—");

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** What the seller promises: a forecast whose temperature is a whole number of degrees. */
const condition = {
  kind: "json.schema",
  schema: { type: "object", required: ["city", "tempC"], properties: { city: { type: "string" }, tempC: { type: "integer" } } },
  maxBytes: 1024,
};
const GOOD = { city: "Lisbon", tempC: 21, sky: "clear" };
const BROKEN = { city: "Lisbon", tempC: "warm-ish", sky: "vibes" };

const processes: Started[] = [];
const servers: Server[] = [];
let stopWatcher: (() => void) | undefined;

async function cleanup(): Promise<void> {
  stopWatcher?.();
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  await Promise.all(processes.map((p) => p.stop()));
}

async function main(): Promise<void> {
  say(bold("\nAeacus demo — refunds for AI-agent purchases, on a local Elysium chain\n"));

  // ── The network: chain + contracts + facilitator, then the verifier, each as its own process ──────────────
  say(dim("Starting a local chain with the Aeacus contracts and the facilitator…"));
  const devnet = await start(["packages/testing/src/devnet-cli.ts", "--rpc-port", "0", "--facilitator-port", "0"], {}, /AGENT_PRIVATE_KEY=0x[0-9a-f]{64}/);
  processes.push(devnet);
  const env = parseEnv(devnet.output());

  const files = new Map<string, Uint8Array>();
  const bucket = createServer((req, res) => {
    const bytes = files.get((req.url ?? "/").slice(1));
    if (!bytes) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from(bytes));
  });
  servers.push(bucket);
  const bucketUrl = `${await listen(bucket)}/`;

  say(dim("Starting the verifier service…"));
  const verifierPort = await freePort();
  const verifierProc = await start(
    ["services/verifier/src/main.ts"],
    {
      ...env,
      VERIFIER_PORT: String(verifierPort),
      PORT: String(verifierPort),
      VERIFIER_PROVIDER: "openai",
      VERIFIER_MODEL: "unused-json-schema-needs-no-model",
      VERIFIER_LLM_API_KEY: "unused",
      EVIDENCE_BUCKET_URL: bucketUrl,
      VERIFIER_PUBLIC_URL: "http://127.0.0.1",
      NODE_ENV: "development",
    },
    /"verifier listening"/,
  );
  processes.push(verifierProc);
  const verifierUrl = `http://127.0.0.1:${verifierPort}`;

  const network: NetworkConfig = loadNetworkConfig(env);
  const publicClient = createPublicClient({ transport: http(network.rpcUrl) }) as PublicClient;
  const verifierAddress = env.VERIFIER_ADDRESS as Hex;
  const buyerKey = env.AGENT_PRIVATE_KEY as Hex;
  const sellerKey = env.SELLER_PRIVATE_KEY as Hex;
  const seller = privateKeyToAccount(sellerKey);
  const publishEvidence = async (bytes: Uint8Array) => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    files.set(sha256, bytes);
    return { uri: `${bucketUrl}${sha256}`, sha256 };
  };

  // The seller's refund float (0.2 USDC in the refund vault) and its published delivery key.
  await prepare({
    network,
    publicClient,
    verifierUrl,
    verifierAddress,
    buyerKey,
    sellerKey,
    deliveryKey: env.SELLER_DELIVERY_KEY as Hex,
    publishEvidence,
    log: () => {},
  });

  // ── The seller: a weather API behind Aeacus pacts ─────────────────────────────────────────────────────────
  const app = new Hono();
  const sellerServer = createServer(getRequestListener(app.fetch));
  servers.push(sellerServer);
  const sellerUrl = await listen(sellerServer);
  const chain = sellerChain({ chainId: network.chainId, rpcUrl: network.rpcUrl, account: seller });
  const config: SellerConfig = {
    network: network.network,
    chainId: network.chainId,
    sellerAddress: seller.address,
    deliveryKey: env.SELLER_DELIVERY_KEY as Hex,
    verifierAddress,
    verifierUrl,
    usdc: network.usdc,
    pactContract: network.pactContract,
    refundVault: network.refundVault!,
    refundUrl: `${sellerUrl}/aeacus/refund`,
    facilitatorUrl: network.facilitatorUrl,
  };
  const escrow: PactRouteOptions<unknown> = {
    mode: "escrow",
    price: "0.10",
    asset: "USDC",
    condition: () => condition,
    refundWindowSeconds: 0,
    silence: "refund",
    deadlines: { verdictSeconds: 900, settleSeconds: 4500 },
  };
  const instant: PactRouteOptions<unknown> = { mode: "exact-refund", price: "0.05", asset: "USDC", condition: () => condition, refundWindowSeconds: 86_400 };
  const route = (path: string, options: PactRouteOptions<unknown>, body: object) => {
    app.use(path, pactHono(options, config));
    app.post(path, (c) => c.json(body));
  };
  route("/forecast", escrow, GOOD);
  route("/forecast-flaky", escrow, BROKEN);
  route("/forecast-instant", instant, BROKEN);
  app.post(
    "/aeacus/refund",
    refundClaimHandlerHono({
      chainId: network.chainId,
      pactContract: network.pactContract,
      refundVault: network.refundVault!,
      sellerAddress: seller.address,
      verifierAddress,
      publicClient,
      chain,
    }),
  );
  // Escrow sellers settle their ALLOWs; this is the same watcher a production seller runs.
  const watcher = watchAndSettle({
    publicClient,
    chainId: network.chainId,
    pactContract: network.pactContract,
    sellerAddress: seller.address,
    facilitator: { facilitatorUrl: network.facilitatorUrl, signer: seller },
    pollIntervalMs: 500,
  });
  stopWatcher = () => watcher.stop();

  // ── The buyer: an AI agent with USDC and no gas ──────────────────────────────────────────────────────────
  const wallet = new WalletKeypair(buyerKey);
  const verifier = new VerifierWitness({ verifierUrl, verifierAddress });
  const agent: Aeacus = createAeacus({
    network,
    wallet,
    verifierUrl,
    publicClient,
    adapters: { discovery: new DiscoveryBazaar({ listings: [] }), reputation: new ReputationIdentity(), gate: new GateManual({ maxAutoApproveAmount: "0.5" }), verifier },
  });

  const usdc = async (who: string) => Number(fromUnits(await publicClient.readContract({ address: network.usdc as Hex, abi: erc20Abi, functionName: "balanceOf", args: [who as Hex] })));
  const balances = async () => ({
    agent: await usdc(wallet.address()),
    seller: await usdc(seller.address),
    escrow: await usdc(network.pactContract),
    vault: await usdc(network.refundVault!),
  });
  const gas = async (who: string) => publicClient.getBalance({ address: who as Hex });

  say(`${green("✓")} chain ${network.chainId} at ${dim(network.rpcUrl)}`);
  say(`${green("✓")} pact contract ${dim(network.pactContract)}, refund vault ${dim(network.refundVault!)}`);
  say(`${green("✓")} facilitator ${dim(network.facilitatorUrl)} (pays the gas)`);
  say(`${green("✓")} verifier ${dim(verifierUrl)} (${dim(verifierAddress)})`);
  say(`${green("✓")} seller "Lisbon weather" ${dim(sellerUrl)}`);
  say(`${green("✓")} agent ${dim(wallet.address())}: ${(await balances()).agent.toFixed(2)} USDC, ${(await gas(wallet.address())) === 0n ? "0 gas" : "some gas"}`);
  say();
  say(`The seller promises: ${cyan('"a forecast for the city, with tempC as a whole number"')} (a JSON schema the verifier checks).`);

  const runId = Date.now().toString(36);
  const pause = async () => {
    if (!STEP) return;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await rl.question(dim("  press Enter to continue… "));
    rl.close();
  };

  const showDelta = (label: string, before: number, after: number) => {
    const d = after - before;
    const sign = d > 0 ? green(`+${d.toFixed(2)}`) : d < 0 ? red(d.toFixed(2)) : dim(" 0.00");
    return `${label.padEnd(8)} ${after.toFixed(2).padStart(7)} USDC  ${sign}`;
  };

  const outcomes: { title: string; state: string; ok: boolean }[] = [];

  async function story(n: number, title: string, path: string, expect: string, explain: string): Promise<void> {
    say();
    say(bold(`── ${n}. ${title} ${"─".repeat(Math.max(0, 70 - title.length))}`));
    await pause();
    const before = await balances();

    const offer = await readOffer(`${sellerUrl}${path}`);
    const price = Number(offer.listing.price).toFixed(2);
    const mode = offer.listing.mode === "escrow" ? "escrow (held until the verdict)" : "instant pay (refundable on a DENY)";
    say(`  ${cyan("agent".padEnd(9))}asks ${path}: 402 Payment Required, ${bold(`${price} USDC`)}, ${mode}`);

    const pact: Pact = await agent.buy({ ...offer.listing, verifier: verifierAddress }, { condition: offer.condition, idempotencyKey: `demo-${runId}-${path}` });
    const held = offer.listing.mode === "escrow" ? "locked in the pact contract" : "paid to the seller";
    say(`  ${cyan("agent".padEnd(9))}signs a Permit2 payment; the facilitator submits it: ${price} USDC ${held}  ${dim(`tx ${short(pact.paymentTx)}`)}`);
    const mid = await balances();
    const holder = offer.listing.mode === "escrow" ? `escrow ${mid.escrow.toFixed(2)}` : `seller ${mid.seller.toFixed(2)}`;
    say(`  ${dim(`         now: agent ${mid.agent.toFixed(2)} USDC, ${holder} USDC`)}`);
    say(`  ${yellow("seller".padEnd(9))}delivers ${bold(new TextDecoder().decode(pact.body))}`);

    const evidence = await publishEvidence(pact.body);
    say(`  ${cyan("agent".padEnd(9))}sends the delivery to the verifier ${dim(`(sha256 ${evidence.sha256.slice(0, 12)}…)`)}`);
    const state = await agent.await(pact, { evidence: [{ ...evidence, mimeType: "application/json" }], timeoutMs: 60_000, pollIntervalMs: 250 });
    const verdict = state === "settled" || state === "paid" ? green("ALLOW") : red("DENY");
    say(`  ${bold("verifier".padEnd(9))}${verdict} → pact ${bold(state)}`);
    say(`  ${dim(explain)}`);

    const after = await balances();
    say(`  ${showDelta("agent", before.agent, after.agent)}`);
    say(`  ${showDelta("seller", before.seller, after.seller)}`);
    say(`  ${showDelta("escrow", before.escrow, after.escrow)}`);
    say(`  ${showDelta("vault", before.vault, after.vault)}`);
    outcomes.push({ title, state, ok: state === expect });
  }

  await story(1, "Escrow, good delivery", "/forecast", "settled", "The forecast matches the promise, so the seller's watcher settles the escrow and the seller is paid.");
  await story(2, "Escrow, broken delivery", "/forecast-flaky", "released", "tempC is not a number. The verifier records DENY on-chain and releases the escrow straight back to the agent.");
  await story(3, "Instant pay, broken delivery", "/forecast-instant", "refunded", "The seller was already paid, so the agent posts the signed DENY to the seller's refund URL and is repaid from the vault.");

  say();
  say(bold("── Summary " + "─".repeat(63)));
  for (const o of outcomes) say(`  ${o.ok ? green("✓") : red("✗")} ${o.title.padEnd(32)} ${o.state}`);
  const end = await balances();
  say(`  agent spent ${(100 - end.agent).toFixed(2)} USDC for one good forecast, and ${(await gas(wallet.address())) === 0n ? "never needed gas" : "used gas"}.`);
  say();
  if (outcomes.some((o) => !o.ok)) throw new Error("a story did not end as expected");
}

main()
  .then(async () => {
    await cleanup();
    process.exit(0);
  })
  .catch(async (err: unknown) => {
    console.error(red(`\ndemo failed: ${err instanceof Error ? err.message : String(err)}`));
    for (const p of processes) console.error(dim(p.output().split("\n").slice(-15).join("\n")));
    await cleanup();
    process.exit(1);
  });
