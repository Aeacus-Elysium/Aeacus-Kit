import { describe, expect, it } from "vitest";
import { ConditionSchema, conditionHash } from "../src/condition.ts";
import { fromUnits, toUnits } from "../src/amount.ts";
import { condition, taskCondition } from "./fixtures.ts";

describe("condition", () => {
  it("accepts the demo condition and hashes it stably", () => {
    expect(ConditionSchema.parse(condition)).toEqual(condition);
    const reordered = { ...condition, items: [...condition.items] };
    expect(conditionHash(reordered)).toBe(conditionHash(condition));
    expect(conditionHash({ ...condition, maxAmount: "291" })).not.toBe(conditionHash(condition));
  });

  it("accepts a task condition and keeps the two kinds apart", () => {
    expect(ConditionSchema.parse(taskCondition)).toEqual(taskCondition);
    expect(conditionHash(taskCondition)).not.toBe(conditionHash(condition));
    expect(ConditionSchema.safeParse({ ...taskCondition, kind: "purchase" }).success).toBe(false);
    expect(ConditionSchema.safeParse({ ...condition, settlement: { role: "cash" } }).success).toBe(false);
  });

  it("rejects a window that ends before it starts", () => {
    const bad = { ...condition, window: { notBefore: condition.window.notAfter, notAfter: condition.window.notBefore } };
    expect(ConditionSchema.safeParse(bad).success).toBe(false);
  });

  it("rejects malformed addresses and amounts", () => {
    expect(ConditionSchema.safeParse({ ...condition, receiver: "0xabc" }).success).toBe(false);
    expect(ConditionSchema.safeParse({ ...condition, maxAmount: "-5" }).success).toBe(false);
    expect(ConditionSchema.safeParse({ ...condition, maxAmount: "1.00000001" }).success).toBe(false);
  });
});

describe("amount", () => {
  it("round-trips through base units", () => {
    expect(toUnits("100")).toBe(100_000_000n);
    expect(toUnits("0.000001")).toBe(1n);
    expect(fromUnits(100_500_000n)).toBe("100.500000");
    expect(fromUnits(1n)).toBe("0.000001");
  });

  it("rejects what a wallet would never sign", () => {
    expect(() => toUnits("1e3")).toThrow(RangeError);
    expect(() => toUnits("-1")).toThrow(RangeError);
    expect(() => toUnits("1.1234567")).toThrow(RangeError);
  });
});
