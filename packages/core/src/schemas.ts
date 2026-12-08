/**
 * Shared data model. Mirrors the Solidity types in contracts/src/AeacusPact.sol and ARCHITECTURE.md §7.2.
 * Change both together.
 *
 * Conventions:
 * - Hashes and ids (`pactId`, `conditionHash`, `envelopeHash`, `bodySha256`) are 64 lowercase hex characters
 *   **without** `0x`, the form Witness envelopes and URLs use. They become `0x…` bytes32 at the chain
 *   boundary (`toBytes32` in `hashing.ts`).
 * - Addresses are `0x` + 40 hex. Compare them with {@link sameAddress}; checksum casing is not significant.
 * - Amounts are decimal strings (`"1.25"`) off-chain and base units (`uint256`, 6 decimals for USDC) on-chain.
 * - Times are unix seconds (block timestamps), never block numbers: Elysium is an Arbitrum Orbit chain, where
 *   `block.number` is not the chain's own block height.
 *
 * TypeScript ↔ Solidity field map (on-chain types only):
 *
 * | TypeScript                       | Solidity (`AeacusPact`)          | Notes                            |
 * |----------------------------------|----------------------------------|----------------------------------|
 * | VerdictAttestation.pactId        | VerdictAttestation.pactId        | bytes32 ↔ hex                    |
 * | VerdictAttestation.conditionHash | VerdictAttestation.conditionHash | bytes32 ↔ hex                    |
 * | VerdictAttestation.envelopeHash  | VerdictAttestation.envelopeHash  | bytes32 ↔ hex                    |
 * | VerdictAttestation.verdict       | VerdictAttestation.verdict       | "ALLOW"/"DENY" ↔ Allow=1/Deny=2  |
 * | VerdictAttestation.amount        | VerdictAttestation.amount        | uint256 base units ↔ string      |
 * | VerdictAttestation.issuedAt      | VerdictAttestation.issuedAt      | uint64 unix seconds              |
 * | UsageVoucher.pactId / units      | usageDigest(pactId, units)       | bytes32 / uint32 (cumulative)    |
 * | PactTerms.cap                    | Pact.cap / OpenParams.cap        | uint256 base units ↔ decimal     |
 * | PactTerms.nonce                  | OpenParams.nonce                 | uint64 ↔ decimal string          |
 * | PactTerms.metered                | Pact.meterKey != 0               |                                  |
 * | PactTerms.silence                | Pact.silence                     | "refund"/"pay" ↔ Refund=1/Pay=2  |
 * | PactTerms.verdictDeadline        | Pact.verdictDeadline             | uint64 unix seconds              |
 * | PactTerms.settleDeadline         | Pact.settleDeadline              | uint64 unix seconds              |
 * | PactTerms.verifier               | Pact.verifier                    | address                          |
 */
import { z } from "zod";

// ---------- primitives ----------
export const Hex64 = z.string().regex(/^[0-9a-f]{64}$/, "expected 64 lowercase hex characters (a sha256 or bytes32, no 0x)");
/** An EVM address: `0x` and 40 hex characters, any casing. */
export const EvmAddress = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "expected an EVM address (0x + 40 hex)");
/** A 65-byte ECDSA signature (or an ERC-1271 one), `0x` hex. */
export const HexSignature = z.string().regex(/^0x([0-9a-fA-F]{2})+$/, "expected a 0x-hex signature");
/** Decimal token amount as a string, up to 6 decimals (USDC). */
export const DecimalAmount = z.string().regex(/^\d+(\.\d{1,6})?$/, "expected a decimal amount with up to 6 decimals");
/** Base units (uint256 on-chain) as a base-10 string. */
export const BaseUnits = z.string().regex(/^\d+$/, "expected an integer amount in base units");
/** Unix seconds (uint64 on-chain). */
export const UnixSeconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export function sameAddress(a: string | undefined | null, b: string | undefined | null): boolean {
  return typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
}

// ---------- enums ----------
export const ModeSchema = z.enum(["exact-refund", "escrow"]);
export const PactStateSchema = z.enum(["funded", "paid", "allowed", "denied", "settled", "released", "refunded"]);
export const TransitionSchema = z.enum(["paid", "settled", "released", "refunded"]);
export const VerdictSchema = z.enum(["ALLOW", "DENY"]);
export const SilenceSchema = z.enum(["refund", "pay"]);

/** Numeric codes used in receipt leaves. */
export const TRANSITION_CODE = { paid: 1, settled: 2, released: 3, refunded: 4 } as const;
/** `AeacusPact.State` ordinals. */
export const STATE_CODE = { none: 0, funded: 1, allowed: 2, denied: 3, settled: 4, released: 5, paid: 6 } as const;

/** x402 scheme names. Escrow pays into the pact contract; exact-refund pays the seller through it. */
export const SCHEMES = { escrow: "pact", "exact-refund": "pact-exact" } as const;

// ---------- 402 extension: accepts[i].extra.aeacus ----------
export const DeadlinesSchema = z.object({
  /** Seconds from open until the verdict deadline. */
  verdictSeconds: z.number().int().positive(),
  /** Seconds from open until the settle deadline; strictly more than `verdictSeconds`. */
  settleSeconds: z.number().int().positive(),
}).refine((d) => d.settleSeconds > d.verdictSeconds, { message: "settleSeconds must be more than verdictSeconds" });

export const AeacusExtraSchema = z.object({
  version: z.literal(1),
  mode: ModeSchema,
  condition: z.record(z.string(), z.unknown()),
  /** The address whose signature the seller's delivery receipts carry. */
  deliveryKey: EvmAddress,
  /** The verifier the seller accepts; escrow pacts snapshot the contract's verifier, which must be this one. */
  verifier: EvmAddress,
  verifierUrl: z.string().url(),
  verify: z.object({ minAmount: DecimalAmount }).optional(),
  /** Both modes go through the pact contract: escrow locks the cap there, exact-refund records the payment. */
  pactContract: EvmAddress,
  chainId: z.number().int().positive(),
  silence: SilenceSchema.optional(),
  deadlines: DeadlinesSchema.optional(),
  /** Exact-refund: the refund vault the seller's float is in. */
  refundVault: EvmAddress.optional(),
  /** Exact-refund: where the buyer POSTs a DENY envelope to be refunded (`refundClaimHandler`). */
  refundUrl: z.string().url().optional(),
  refundWindowSeconds: z.number().int().nonnegative(),
  meter: z.object({ unit: z.string(), unitPrice: DecimalAmount }).optional(),
});

// ---------- pact terms (off-chain view of a pact, both modes) ----------
export const PactTermsSchema = z.object({
  pactId: Hex64,
  mode: ModeSchema,
  chainId: z.number().int().positive(),
  pactContract: EvmAddress,
  buyer: EvmAddress,
  seller: EvmAddress,
  resourceUrl: z.string().url(),
  cap: DecimalAmount,
  nonce: z.string().regex(/^\d+$/),
  conditionHash: Hex64,
  condition: z.record(z.string(), z.unknown()),
  verifier: EvmAddress,
  /** The seller's delivery key from the 402 terms; signs `X-Aeacus-Delivery`. */
  deliveryKey: EvmAddress.optional(),
  metered: z.boolean(),
  verify: z.object({ minAmount: DecimalAmount }).optional(),
  silence: SilenceSchema.optional(),
  verdictDeadline: UnixSeconds.optional(),
  settleDeadline: UnixSeconds.optional(),
  refundWindowSeconds: z.number().int().nonnegative(),
  /** Exact-refund: the seller's refund-claim URL from the 402 terms. */
  refundUrl: z.string().url().optional(),
});

// ---------- signed messages (match the Solidity structs) ----------
export const VerdictAttestationSchema = z.object({
  pactId: Hex64,
  conditionHash: Hex64,
  envelopeHash: Hex64,
  verdict: VerdictSchema,
  amount: BaseUnits,
  issuedAt: UnixSeconds,
});

export const UsageVoucherSchema = z.object({
  pactId: Hex64,
  units: z.number().int().nonnegative().max(4_294_967_295),
});

/** Parsed `X-Aeacus-Delivery` header: `sha256=<body hash>; sig=<0x EIP-712 signature>`. */
export const DeliveryReceiptSchema = z.object({
  pactId: Hex64,
  bodySha256: Hex64,
  signature: HexSignature,
});

// ---------- certificate ----------
export const LeafInputSchema = z.object({
  transition: z.string(),
  toSellerUnits: z.string(),
  toBuyerUnits: z.string(),
  envelopeHash: Hex64.nullable(),
  timestamp: z.number().int().nullable(),
});

export const CertificateSchema = z.object({
  pactId: Hex64,
  transition: TransitionSchema,
  toSeller: DecimalAmount,
  toBuyer: DecimalAmount,
  envelopeHash: Hex64.optional(),
  leaf: Hex64,
  leafInput: LeafInputSchema.optional(),
  status: z.enum(["pending", "anchored"]),
  proof: z.array(Hex64).optional(),
  batchId: z.number().int().optional(),
  root: Hex64.optional(),
  receiptAnchor: EvmAddress,
  chainId: z.number().int().positive(),
  txs: z.array(z.object({ stage: z.string(), hash: z.string() })),
});

export type Mode = z.infer<typeof ModeSchema>;
export type PactState = z.infer<typeof PactStateSchema>;
export type Transition = z.infer<typeof TransitionSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type Silence = z.infer<typeof SilenceSchema>;
export type Deadlines = z.infer<typeof DeadlinesSchema>;
export type AeacusExtra = z.infer<typeof AeacusExtraSchema>;
export type PactTerms = z.infer<typeof PactTermsSchema>;
export type VerdictAttestation = z.infer<typeof VerdictAttestationSchema>;
export type UsageVoucher = z.infer<typeof UsageVoucherSchema>;
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;
export type LeafInput = z.infer<typeof LeafInputSchema>;
export type Certificate = z.infer<typeof CertificateSchema>;
