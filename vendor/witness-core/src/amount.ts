/** USDC on Elysium carries 6 decimals; amounts are integers of base units. */
export const ASSET_DECIMALS = 6;

const AMOUNT_RE = /^\d+(\.\d+)?$/;

/** "100.5" -> 100500000n. Rejects negatives, exponents and extra precision. */
export function toUnits(amount: string, decimals = ASSET_DECIMALS): bigint {
  if (!AMOUNT_RE.test(amount)) throw new RangeError(`invalid amount: ${amount}`);
  const [whole, frac = ""] = amount.split(".");
  if (frac.length > decimals) throw new RangeError(`too many decimals in amount: ${amount}`);
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** 100500000n -> "100.500000" */
export function fromUnits(units: bigint, decimals = ASSET_DECIMALS): string {
  if (units < 0n) throw new RangeError("negative amount");
  const s = units.toString().padStart(decimals + 1, "0");
  return s.slice(0, -decimals) + "." + s.slice(-decimals);
}
