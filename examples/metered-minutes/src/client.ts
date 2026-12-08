/** The buyer side: a meter loop that signs a cumulative voucher per minute and sends it to the seller. */
import { startMeterLoop, type MeterLoop, type SignedUsageVoucher } from "@aeacus/agent";
import type { Deployment } from "@aeacus/core";

export interface MeteredClientOptions {
  pactId: string;
  /** The meter key the pact was opened with. */
  meterKey: `0x${string}`;
  deployment: Deployment;
  unitPrice: string;
  cap: string;
  /** Where the seller takes vouchers, e.g. `https://seller/meter/voucher`. */
  voucherUrl: string;
  fetchImpl?: typeof fetch;
}

export interface MeteredClientSession {
  loop: MeterLoop;
  sent: SignedUsageVoucher[];
}

export function startMeteredClient(options: MeteredClientOptions): MeteredClientSession {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const sent: SignedUsageVoucher[] = [];
  const loop = startMeterLoop(options.pactId, options.unitPrice, options.cap, {
    deployment: options.deployment,
    meterKey: options.meterKey,
    onVoucher: async (signed) => {
      const res = await doFetch(options.voucherUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pactId: options.pactId, units: signed.voucher.units, signature: signed.signature }),
      });
      if (!res.ok) throw new Error(`the seller refused the voucher: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`}`);
      sent.push(signed);
    },
  });
  return { loop, sent };
}
