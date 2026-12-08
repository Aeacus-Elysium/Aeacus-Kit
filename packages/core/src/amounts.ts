/**
 * The only place decimal amounts and token base units are converted (ARCHITECTURE §7).
 * String-based and exact: no floating point anywhere.
 *
 * USDC on Elysium has 6 decimals, so `"1.25"` is `1_250_000n` base units.
 */

export const USDC_DECIMALS = 6;
/** uint256, the on-chain amount type. */
const UINT256_MAX = (1n << 256n) - 1n;

function pattern(decimals: number): RegExp {
  return decimals === 0 ? /^(\d+)$/ : new RegExp(`^(\\d+)(?:\\.(\\d{1,${decimals}}))?$`);
}

/** `"1.25"` → `1250000n`. Rejects negatives, more decimals than the token has, and anything non-decimal. */
export function toUnits(decimal: string, decimals: number = USDC_DECIMALS): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error(`invalid decimals ${decimals}`);
  const match = pattern(decimals).exec(decimal);
  if (!match) throw new Error(`invalid amount ${JSON.stringify(decimal)}: expected up to ${decimals} decimals`);
  const whole = BigInt(match[1]!);
  const fraction = BigInt((match[2] ?? "").padEnd(decimals, "0") || "0");
  const units = whole * 10n ** BigInt(decimals) + fraction;
  if (units > UINT256_MAX) throw new Error(`amount ${decimal} exceeds uint256`);
  return units;
}

/** `1250000n` → `"1.25"`; trailing zeros trimmed, no exponent notation. */
export function fromUnits(units: bigint, decimals: number = USDC_DECIMALS): string {
  if (units < 0n || units > UINT256_MAX) throw new Error("amount outside the uint256 range");
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const fraction = decimals === 0 ? "" : (units % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole}${fraction ? `.${fraction}` : ""}`;
}
