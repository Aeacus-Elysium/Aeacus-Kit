import { describe, expect, it } from "vitest";
import { fromUnits, toUnits, USDC_DECIMALS } from "../src/amounts.ts";

describe("toUnits / fromUnits (USDC, 6 decimals)", () => {
  it("uses 6 decimals", () => expect(USDC_DECIMALS).toBe(6));

  it.each([
    ["0", 0n, "0"],
    ["1", 1_000_000n, "1"],
    ["1.25", 1_250_000n, "1.25"],
    ["0.000001", 1n, "0.000001"],
    ["123456789.123456", 123_456_789_123_456n, "123456789.123456"],
    ["1.500000", 1_500_000n, "1.5"],
    ["007", 7_000_000n, "7"],
  ])("%s ⇄ %s", (decimal, units, canonical) => {
    expect(toUnits(decimal)).toBe(units);
    expect(fromUnits(units)).toBe(canonical);
  });

  it("round-trips the uint256 maximum", () => {
    const max = (1n << 256n) - 1n;
    expect(toUnits(fromUnits(max))).toBe(max);
  });

  it("supports other decimals", () => {
    expect(toUnits("1.5", 18)).toBe(1_500_000_000_000_000_000n);
    expect(fromUnits(1n, 18)).toBe("0.000000000000000001");
    expect(toUnits("12", 0)).toBe(12n);
    expect(() => toUnits("1.5", 0)).toThrow();
  });

  it.each(["", "-1", "1.1234567", "1e3", ".5", "1.", "0x10", " 1", "1,5", "NaN"])("rejects %j", (bad) =>
    expect(() => toUnits(bad)).toThrow(),
  );

  it("rejects values outside uint256", () => {
    expect(() => toUnits(fromUnits((1n << 256n) - 1n) + "1")).toThrow();
    expect(() => fromUnits(1n << 256n)).toThrow();
    expect(() => fromUnits(-1n)).toThrow();
  });
});
