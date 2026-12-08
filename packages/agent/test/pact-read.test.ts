/** K-26: the buyer's view of the contract's release rule (strict deadlines against block time, as on-chain). */
import { describe, expect, it } from "vitest";
import { readPact, releaseNow, type RawPact } from "../src/pact-read.ts";

const base: RawPact = {
  state: 1,
  buyer: "0x1111111111111111111111111111111111111111",
  seller: "0x2222222222222222222222222222222222222222",
  cap: 10_000_000n,
  allowedAmount: 0n,
  paidToSeller: 0n,
  returnedToBuyer: 0n,
  openedAt: 1_000,
  verdictDeadline: 2_000,
  settleDeadline: 5_000,
  silence: 1,
  metered: false,
  verdictRecorded: false,
  verifier: "0x3333333333333333333333333333333333333333",
};

describe("releaseNow", () => {
  it.each([
    ["denied, before any deadline", { state: 3 }, 1_500, true],
    ["funded, silence refund, at the verdict deadline (strict)", {}, 2_000, false],
    ["funded, silence refund, one second past the verdict deadline", {}, 2_001, true],
    ["funded, silence pay, past the verdict deadline", { silence: 2 }, 3_000, false],
    ["funded, metered, past the verdict deadline", { metered: true }, 3_000, false],
    ["allowed, at the settle deadline", { state: 2 }, 5_000, false],
    ["allowed, past the settle deadline", { state: 2 }, 5_001, true],
    ["funded, silence pay, past the settle deadline", { silence: 2 }, 5_001, true],
    ["settled", { state: 4 }, 99_999, false],
    ["released", { state: 5 }, 99_999, false],
    ["paid (exact): never released, refunds come from the vault", { state: 6, silence: 0 }, 99_999, false],
  ] as const)("%s", (_name, patch, now, expected) => {
    expect(releaseNow({ ...base, ...patch }, now).now).toBe(expected);
  });
});

describe("readPact", () => {
  it("refuses a malformed id without reading the chain", async () => {
    const reader = { getPact: () => Promise.reject(new Error("should not be called")), now: () => Promise.reject(new Error("no")) };
    expect(await readPact(reader, "xyz")).toMatchObject({ found: false });
  });

  it("says when the contract has no such pact", async () => {
    expect(await readPact({ getPact: async () => null, now: async () => 1 }, "ab".repeat(32))).toMatchObject({ found: false, reason: expect.stringMatching(/no pact/) });
  });

  it("throws on a state the contract does not define, instead of guessing", async () => {
    await expect(readPact({ getPact: async () => ({ ...base, state: 9 }), now: async () => 1 }, "aa".repeat(32))).rejects.toThrow(/unknown state 9/);
  });

  it("converts amounts to decimal USDC and names the mode", async () => {
    const s = await readPact({ getPact: async () => ({ ...base, state: 4, paidToSeller: 750_000n, returnedToBuyer: 250_000n }), now: async () => 6_000 }, "0xAA" + "aa".repeat(31));
    expect(s).toMatchObject({ found: true, pactId: "aa".repeat(32), mode: "escrow", state: "settled", paidToSeller: "0.75", returnedToBuyer: "0.25", silence: "refund", now: 6_000 });
    const paid = await readPact({ getPact: async () => ({ ...base, state: 6, silence: 0 }), now: async () => 6_000 }, "aa".repeat(32));
    expect(paid).toMatchObject({ found: true, mode: "exact-refund", state: "paid", silence: null });
  });
});
