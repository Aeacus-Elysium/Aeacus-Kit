import { describe, it, expect } from "vitest";
import { recoverTypedDataAddress } from "viem";
import { usageMessage, usageTypedData } from "@aeacus/core";
import { createMeterKey, startMeterLoop } from "../src/meter-loop.ts";

describe("startMeterLoop (P7-02)", () => {
  const pactId = "11".repeat(32);
  const deployment = { chainId: 99901, pactContract: "0x5555555555555555555555555555555555555555" };
  const key = createMeterKey();

  it("signs cumulative EIP-712 vouchers with the meter key, up to the cap", async () => {
    const loop = startMeterLoop(pactId, "0.1", "0.3", { deployment, meterKey: key.privateKey });
    expect(loop.meterAddress).toBe(key.address);

    const v1 = await loop.tick(1);
    expect(v1.voucher).toEqual({ pactId, units: 1 });
    expect(v1.digest).toBe(usageMessage(deployment, v1.voucher));
    expect(await recoverTypedDataAddress({ ...usageTypedData(deployment, v1.voucher), signature: v1.signature as `0x${string}` })).toBe(key.address);

    const v2 = await loop.tick(2);
    expect(v2.voucher.units).toBe(3);
    expect(loop.getUnits()).toBe(3);
    await expect(loop.tick(1)).rejects.toThrow(/Meter cap exceeded/);
    expect(loop.getUnits()).toBe(3);
    expect(loop.getLatestVoucher()).toBe(v2);
  });

  it("refuses a zero unit price and non-integer units", async () => {
    expect(() => startMeterLoop(pactId, "0", "1", { deployment })).toThrow(/positive/);
    const loop = startMeterLoop(pactId, "0.1", "1", { deployment });
    await expect(loop.tick(0)).rejects.toThrow(/positive integer/);
    await expect(loop.tick(1.5)).rejects.toThrow(/positive integer/);
  });

  it("calls onVoucher on every tick, and stops", async () => {
    const units: number[] = [];
    const loop = startMeterLoop(pactId, "0.05", "0.2", { deployment, onVoucher: (v) => void units.push(v.voucher.units) });
    await loop.tick(1);
    await loop.tick(1);
    expect(units).toEqual([1, 2]);
    loop.stop();
    expect(loop.isActive()).toBe(false);
    await expect(loop.tick(1)).rejects.toThrow(/already stopped/);
  });

  it("fires periodically with intervalMs", async () => {
    const units: number[] = [];
    const loop = startMeterLoop(pactId, "0.01", "0.5", { deployment, intervalMs: 15, onVoucher: (v) => void units.push(v.voucher.units) });
    await new Promise((r) => setTimeout(r, 80));
    loop.stop();
    expect(units.length).toBeGreaterThanOrEqual(2);
  });

  it("serializes concurrent ticks: one voucher at a time, each cumulative", async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const loop = startMeterLoop(pactId, "0.01", "0.5", {
      deployment,
      onVoucher: async () => {
        maxConcurrent = Math.max(maxConcurrent, ++inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
      },
    });
    const [v1, v2] = await Promise.all([loop.tick(1), loop.tick(1)]);
    expect(maxConcurrent).toBe(1);
    expect([v1.voucher.units, v2.voucher.units].sort()).toEqual([1, 2]);
    loop.stop();
  });

  it("stops after maxRetries failed hand-offs", async () => {
    const loop = startMeterLoop(pactId, "0.01", "0.5", { deployment, maxRetries: 2, onVoucher: () => Promise.reject(new Error("seller down")) });
    await expect(loop.tick(1)).rejects.toThrow(/seller down/);
    expect(loop.isActive()).toBe(true);
    await expect(loop.tick(1)).rejects.toThrow(/seller down/);
    expect(loop.isActive()).toBe(false);
  });
});
