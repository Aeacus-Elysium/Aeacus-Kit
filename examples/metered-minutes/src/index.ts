/**
 * Pay-per-minute demo (credit: Ficha), ROADMAP P7-04. Runs a whole metered session on a local in-process
 * devchain with the real Aeacus contracts, facilitator and verifier: no configuration, no real funds.
 *
 *   pnpm build && node examples/metered-minutes/src/index.ts
 */
import { createMeterKey } from "@aeacus/agent";
import { createTestNetwork } from "@aeacus/testing";
import { createMeteredServer } from "./server.ts";
import { startMeteredClient } from "./client.ts";

const ORIGIN = "https://minutes.local";

export interface MeteredDemoResult {
  pactId: string;
  minutes: number;
  /** USDC, decimal. */
  sellerReceived: string;
  buyerBalance: string;
}

export async function runMeteredDemo(options: { minutes?: number; unitPrice?: string; cap?: string; log?: (m: string) => void } = {}): Promise<MeteredDemoResult> {
  const log = options.log ?? console.log;
  const minutes = options.minutes ?? 3;
  const unitPrice = options.unitPrice ?? "0.05";
  const cap = options.cap ?? "0.25";
  const net = await createTestNetwork();
  try {
    const seller = await net.seller();
    let chainNow = await net.chain.now();
    const server = createMeteredServer({ config: seller.config, facilitator: seller.facilitator, sellerKey: seller.key, publicClient: net.chain.publicClient, unitPrice, cap, now: () => chainNow });
    await net.mount(ORIGIN, server.app);

    const { agent, address } = await net.agent({ balance: "1" });
    const meter = createMeterKey();
    const offer = await net.offer(`${ORIGIN}/session`);
    const pact = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: `minutes_${Date.now()}`, meterKey: meter.address });
    const pactId = pact.terms.pactId;
    log(`Session open: pact ${pactId}, ${unitPrice} USDC/minute, cap ${cap} USDC locked`);

    const deployment = { chainId: net.chain.chainId, pactContract: net.chain.addresses.pactContract };
    const client = startMeteredClient({ pactId, meterKey: meter.privateKey, deployment, unitPrice, cap, voucherUrl: `${ORIGIN}/meter/voucher`, fetchImpl: net.fetch });
    for (let i = 0; i < minutes; i++) {
      const v = await client.loop.tick(1);
      log(`  minute ${v.voucher.units}: voucher signed by the meter key, accepted by the seller`);
    }
    client.loop.stop();

    chainNow = await net.chain.now();
    const res = await net.fetch(`${ORIGIN}/meter/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pactId }) });
    const closed = (await res.json()) as { closed?: boolean; units?: number; txHash?: string; error?: string };
    if (!closed.closed) throw new Error(`the meter did not close: ${closed.error ?? `HTTP ${res.status}`}`);
    const result = { pactId, minutes: closed.units!, sellerReceived: await net.balance(seller.address), buyerBalance: await net.balance(address) };
    log(`Meter closed in ${closed.txHash}: seller paid ${result.sellerReceived} USDC for ${result.minutes} minutes; buyer holds ${result.buyerBalance} USDC`);
    return result;
  } finally {
    await net.close();
  }
}

if (process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js")) {
  runMeteredDemo().catch((err: unknown) => {
    console.error(`Demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
