/**
 * The two x402 schemes Aeacus uses on EVM chains, and their payloads (ARCHITECTURE §6.4).
 *
 * - `pact` (escrow): the buyer signs one Permit2 `PermitWitnessTransferFrom` whose witness is the full
 *   `OpenParams`; the facilitator calls `AeacusPact.openWithPermit2`, which moves `cap` into escrow.
 * - `pact-exact` (exact-refund): the same with `PayParams`; `AeacusPact.payWithPermit2` pays the seller and
 *   records the pact so refunds can be checked against it.
 *
 * Either may carry `approval`: an EIP-2612 permit from the buyer to Permit2, for a buyer that has never
 * approved Permit2. The facilitator submits it first, so a buyer never needs gas (HYPE).
 */
import { z } from "zod";
import { EvmAddress, HexSignature } from "./schemas.ts";
import type { OpenParams, PayParams } from "./hashing.ts";

const Uint = z.string().regex(/^\d+$/, "expected an unsigned integer as a decimal string");
const Bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "expected 0x + 64 hex");

export const OpenParamsWire = z.object({
  buyer: EvmAddress,
  seller: EvmAddress,
  cap: Uint,
  nonce: Uint,
  conditionHash: Bytes32,
  unitPrice: Uint,
  meterKey: EvmAddress,
  silence: z.union([z.literal(1), z.literal(2)]),
  verdictDeadline: Uint,
  settleDeadline: Uint,
});

export const PayParamsWire = z.object({
  buyer: EvmAddress,
  seller: EvmAddress,
  amount: Uint,
  nonce: Uint,
  conditionHash: Bytes32,
});

export const Permit2Wire = z.object({
  /** Permit2 unordered nonce. */
  nonce: Uint,
  /** Unix seconds. */
  deadline: Uint,
  signature: HexSignature,
});

/** EIP-2612 `permit(buyer, permit2, value, deadline, sig)` on the token. */
export const ApprovalWire = z.object({
  value: Uint,
  deadline: Uint,
  signature: HexSignature,
});

export const PactPayloadSchema = z.object({
  params: OpenParamsWire,
  permit: Permit2Wire,
  approval: ApprovalWire.optional(),
});

export const ExactPayloadSchema = z.object({
  params: PayParamsWire,
  permit: Permit2Wire,
  approval: ApprovalWire.optional(),
});

export type OpenParamsOnWire = z.infer<typeof OpenParamsWire>;
export type PayParamsOnWire = z.infer<typeof PayParamsWire>;
export type PactPayload = z.infer<typeof PactPayloadSchema>;
export type ExactPayload = z.infer<typeof ExactPayloadSchema>;
export type ApprovalOnWire = z.infer<typeof ApprovalWire>;

export function openParamsFromWire(w: OpenParamsOnWire): OpenParams {
  return {
    buyer: w.buyer as `0x${string}`,
    seller: w.seller as `0x${string}`,
    cap: BigInt(w.cap),
    nonce: BigInt(w.nonce),
    conditionHash: w.conditionHash.toLowerCase() as `0x${string}`,
    unitPrice: BigInt(w.unitPrice),
    meterKey: w.meterKey as `0x${string}`,
    silence: w.silence,
    verdictDeadline: BigInt(w.verdictDeadline),
    settleDeadline: BigInt(w.settleDeadline),
  };
}

export function openParamsToWire(p: OpenParams): OpenParamsOnWire {
  return {
    buyer: p.buyer,
    seller: p.seller,
    cap: p.cap.toString(),
    nonce: p.nonce.toString(),
    conditionHash: p.conditionHash,
    unitPrice: p.unitPrice.toString(),
    meterKey: p.meterKey,
    silence: p.silence as 1 | 2,
    verdictDeadline: p.verdictDeadline.toString(),
    settleDeadline: p.settleDeadline.toString(),
  };
}

export function payParamsFromWire(w: PayParamsOnWire): PayParams {
  return {
    buyer: w.buyer as `0x${string}`,
    seller: w.seller as `0x${string}`,
    amount: BigInt(w.amount),
    nonce: BigInt(w.nonce),
    conditionHash: w.conditionHash.toLowerCase() as `0x${string}`,
  };
}

export function payParamsToWire(p: PayParams): PayParamsOnWire {
  return {
    buyer: p.buyer,
    seller: p.seller,
    amount: p.amount.toString(),
    nonce: p.nonce.toString(),
    conditionHash: p.conditionHash,
  };
}

/** The EIP-2612 `Permit` type. */
export const PERMIT_TYPES = {
  Permit: [
    { name: "owner", type: "address" },
    { name: "spender", type: "address" },
    { name: "value", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;

/** What the facilitator reports back in `SettleResponse.extensions.aeacus`. */
export interface AeacusSettleExtension {
  pactId: string;
  /** Unix seconds of the block the payment landed in. */
  timestamp: number;
  blockNumber: string;
}
