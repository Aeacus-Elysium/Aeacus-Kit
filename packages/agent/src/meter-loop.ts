/**
 * Metered pacts: signs cumulative `UsageVoucher(pactId, units)`s with the buyer's meter key, never beyond the
 * cap (ADR-010). Hand each voucher to the seller; it closes the meter with the latest. ROADMAP P7-02.
 */
import { accountFromKey, generatePrivateKey, toUnits, usageMessage, usageTypedData, type Deployment, type LocalAccount, type UsageVoucher } from "@aeacus/core";

export interface SignedUsageVoucher {
  voucher: UsageVoucher;
  signature: string;
  digest: string;
}

export interface MeterLoopOptions {
  /** The pact contract the vouchers are for. */
  deployment: Deployment;
  /** The meter key (32-byte hex). Its address must be the `meterKey` the pact was opened with. Default: fresh. */
  meterKey?: string;
  intervalMs?: number;
  onVoucher?: (signed: SignedUsageVoucher) => Promise<void> | void;
  onError?: (err: Error) => void;
  maxRetries?: number;
}

export interface MeterLoop {
  /** The meter key's address, to pass to `buy` as `meterKey`. */
  readonly meterAddress: string;
  /** Signs a cumulative voucher with additional units; throws if the cap would be exceeded. */
  tick(unitsToAdd?: number): Promise<SignedUsageVoucher>;
  getUnits(): number;
  getLatestVoucher(): SignedUsageVoucher | null;
  stop(): void;
  isActive(): boolean;
}

/** A meter key for a metered purchase: pass `address` to `buy`, then the key to `startMeterLoop`. */
export function createMeterKey(): { address: string; privateKey: `0x${string}` } {
  const privateKey = generatePrivateKey();
  return { address: accountFromKey(privateKey).address, privateKey };
}

export function startMeterLoop(pactId: string, unitPrice: string, cap: string, options: MeterLoopOptions): MeterLoop {
  const price = toUnits(unitPrice);
  const capUnits = toUnits(cap);
  if (price === 0n) throw new Error("unitPrice must be positive");
  const account: LocalAccount = accountFromKey(options.meterKey ?? generatePrivateKey());

  let currentUnits = 0;
  let latestVoucher: SignedUsageVoucher | null = null;
  let active = true;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<SignedUsageVoucher> | null = null;
  let retryCount = 0;
  const maxRetries = options.maxRetries ?? 3;

  async function sign(unitsToAdd: number): Promise<SignedUsageVoucher> {
    if (!Number.isInteger(unitsToAdd) || unitsToAdd < 1) throw new Error("unitsToAdd must be a positive integer");
    const nextUnits = currentUnits + unitsToAdd;
    if (nextUnits > 4_294_967_295) throw new Error("units exceed uint32");
    const nextAmount = BigInt(nextUnits) * price;
    if (nextAmount > capUnits) {
      const err = new Error(`Meter cap exceeded: ${nextUnits} units cost ${nextAmount} base units, over the cap of ${capUnits}`);
      options.onError?.(err);
      throw err;
    }
    const voucher: UsageVoucher = { pactId, units: nextUnits };
    const signature = await account.signTypedData(usageTypedData(options.deployment, voucher));
    const signed: SignedUsageVoucher = { voucher, signature, digest: usageMessage(options.deployment, voucher) };
    currentUnits = nextUnits;
    latestVoucher = signed;
    if (options.onVoucher) {
      try {
        await options.onVoucher(signed);
        retryCount = 0;
      } catch (voucherErr) {
        retryCount++;
        if (retryCount >= maxRetries) stop();
        throw voucherErr;
      }
    }
    return signed;
  }

  async function tick(unitsToAdd = 1): Promise<SignedUsageVoucher> {
    if (!active) throw new Error("MeterLoop has already stopped");
    // One voucher at a time: a concurrent tick waits for the one in flight, then signs its own units.
    while (inFlight) await inFlight.catch(() => undefined);
    inFlight = sign(unitsToAdd);
    try {
      return await inFlight;
    } finally {
      inFlight = null;
    }
  }

  function stop(): void {
    active = false;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  if (options.intervalMs && options.intervalMs > 0) {
    timer = setInterval(() => {
      if (inFlight) return;
      tick().catch((err: unknown) => {
        if (options.onError && err instanceof Error) options.onError(err);
      });
    }, options.intervalMs);
  }

  return { meterAddress: account.address, tick, getUnits: () => currentUnits, getLatestVoucher: () => latestVoucher, stop, isActive: () => active };
}
