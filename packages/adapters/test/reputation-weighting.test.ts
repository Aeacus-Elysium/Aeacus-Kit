import { describe, expect, it } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { computeWeightedReputation, type PactHistoryRecord } from "../src/index.ts";

const addr = () => privateKeyToAccount(generatePrivateKey()).address;
const DAY = 86_400;
const NOW = 1_800_000_000;

describe("Reputation weighting (P9-03, FR-D3, B9)", () => {
  const seller = addr();

  it("ranks an authentic multi-buyer seller far above a wash trader, and excludes self-dealing", () => {
    const authentic: PactHistoryRecord[] = Array.from({ length: 10 }, (_, i) => ({
      pactId: i.toString(16).padStart(64, "0"),
      seller,
      buyer: addr(),
      amount: "10",
      timestamp: NOW - 60 * DAY + i * DAY,
      verdict: "allow",
    }));
    const washBuyer = addr();
    const wash: PactHistoryRecord[] = [
      ...Array.from({ length: 9 }, (_, i) => ({ pactId: `${i}`.padStart(64, "f"), seller, buyer: washBuyer, amount: "10", timestamp: NOW - 60 * DAY + i * DAY, verdict: "allow" as const })),
      { pactId: "e".repeat(64), seller, buyer: seller.toLowerCase(), amount: "100", timestamp: NOW - DAY, verdict: "allow" },
    ];

    const a = computeWeightedReputation(seller, authentic, NOW);
    const w = computeWeightedReputation(seller, wash, NOW);
    expect(a.score).toBeGreaterThan(70);
    expect(a.uniqueBuyers).toBe(10);
    expect(w.score).toBeLessThan(a.score);
    expect(w.selfDealingExcluded).toBe(1);
    expect(w.uniqueBuyers).toBe(1);
  });

  it("gives no reputation for no history, and ignores other sellers' pacts", () => {
    expect(computeWeightedReputation(seller, [], NOW).score).toBe(0);
    const other = computeWeightedReputation(seller, [{ pactId: "a".repeat(64), seller: addr(), buyer: addr(), amount: "5", timestamp: NOW, verdict: "allow" }], NOW);
    expect(other.score).toBe(0);
  });

  it("a brand-new seller scores below the same history spread over months", () => {
    const history = (start: number): PactHistoryRecord[] =>
      Array.from({ length: 5 }, (_, i) => ({ pactId: `${start}${i}`.padStart(64, "0"), seller, buyer: addr(), amount: "10", timestamp: start + i * 60, verdict: "allow" }));
    expect(computeWeightedReputation(seller, history(NOW - 3600), NOW).score).toBeLessThan(computeWeightedReputation(seller, history(NOW - 90 * DAY), NOW).score);
  });
});
