/**
 * Identifiers and signed messages. ARCHITECTURE.md §4.3.
 *
 * Everything signed is EIP-712 typed data under the pact contract's domain (`name: "Aeacus", version: "1"`,
 * chain id, pact contract address), so every signature is bound to one deployment on one chain. The buyer's
 * payment authorizations are Permit2 `PermitWitnessTransferFrom` messages whose witness is the full pact
 * terms. Must match contracts/src/AeacusPact.sol exactly; `packages/testing/test/parity.test.ts` checks it against the
 * compiled contract.
 */
import { createHash } from "node:crypto";
import { encodeAbiParameters, hashTypedData, keccak256, type Hex, type TypedDataDomain } from "viem";
import { TRANSITION_CODE, type Silence, type Transition, type UsageVoucher, type VerdictAttestation } from "./schemas.ts";

export const RECEIPT_DOMAIN = "aeacus-receipt-v1";
export const EIP712_NAME = "Aeacus";
export const EIP712_VERSION = "1";

// ---------------------------------------------------------------- encoding

/** 64-hex id or hash → `0x…` bytes32. */
export function toBytes32(hex: string): Hex {
  const clean = hex.toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error(`expected 32 bytes of hex, got ${JSON.stringify(hex)}`);
  return `0x${clean}`;
}

/** `0x…` bytes32 → 64 lowercase hex, the form ids take off-chain. */
export function fromBytes32(hex: string): string {
  return toBytes32(hex).slice(2);
}

/** JSON Canonicalization Scheme (RFC 8785). */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("cannot canonicalize a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => canonicalize(v === undefined ? null : v)).join(",") + "]";
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(record[k])).join(",") + "}";
  }
  throw new TypeError(`cannot canonicalize a value of type ${typeof value}`);
}

/** Witness `conditionHash()`: sha256 of canonical JSON, as 64 hex. */
export function conditionHash(condition: Record<string, unknown>): string {
  return createHash("sha256").update(Buffer.from(canonicalize(condition), "utf8")).digest("hex");
}

/** `uint64(bytes8(sha256(idempotencyKey)))`: the same key always gives the same pact. */
export function nonceFromIdempotencyKey(idempotencyKey: string): bigint {
  return createHash("sha256").update(Buffer.from(idempotencyKey, "utf8")).digest().readBigUInt64BE(0);
}

export interface PactIdInput {
  chainId: number;
  /** The `AeacusPact` contract. */
  pactContract: string;
  buyer: string;
  seller: string;
  nonce: bigint;
  /** 64 hex. */
  conditionHash: string;
}

/** `keccak256(abi.encode(chainId, pactContract, buyer, seller, nonce, conditionHash))`, as 64 hex. */
export function pactId(input: PactIdInput): string {
  const encoded = encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint64" }, { type: "bytes32" }],
    [
      BigInt(input.chainId),
      input.pactContract as Hex,
      input.buyer as Hex,
      input.seller as Hex,
      input.nonce,
      toBytes32(input.conditionHash),
    ],
  );
  return keccak256(encoded).slice(2);
}

// ---------------------------------------------------------------- EIP-712

export function aeacusDomain(chainId: number, pactContract: string): TypedDataDomain {
  return { name: EIP712_NAME, version: EIP712_VERSION, chainId, verifyingContract: pactContract as Hex };
}

export const SILENCE_CODE: Record<Silence, number> = { refund: 1, pay: 2 };
export const VERDICT_CODE = { ALLOW: 1, DENY: 2 } as const;

export const AEACUS_TYPES = {
  OpenParams: [
    { name: "buyer", type: "address" },
    { name: "seller", type: "address" },
    { name: "cap", type: "uint256" },
    { name: "nonce", type: "uint64" },
    { name: "conditionHash", type: "bytes32" },
    { name: "unitPrice", type: "uint256" },
    { name: "meterKey", type: "address" },
    { name: "silence", type: "uint8" },
    { name: "verdictDeadline", type: "uint64" },
    { name: "settleDeadline", type: "uint64" },
  ],
  PayParams: [
    { name: "buyer", type: "address" },
    { name: "seller", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint64" },
    { name: "conditionHash", type: "bytes32" },
  ],
  VerdictAttestation: [
    { name: "pactId", type: "bytes32" },
    { name: "conditionHash", type: "bytes32" },
    { name: "envelopeHash", type: "bytes32" },
    { name: "verdict", type: "uint8" },
    { name: "amount", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ],
  UsageVoucher: [
    { name: "pactId", type: "bytes32" },
    { name: "units", type: "uint32" },
  ],
  SettleAuthorization: [
    { name: "pactId", type: "bytes32" },
    { name: "actual", type: "uint256" },
    { name: "deadline", type: "uint64" },
  ],
  CloseMeterAuthorization: [
    { name: "pactId", type: "bytes32" },
    { name: "units", type: "uint32" },
    { name: "deadline", type: "uint64" },
  ],
  Delivery: [
    { name: "pactId", type: "bytes32" },
    { name: "bodySha256", type: "bytes32" },
  ],
} as const;

/** `AeacusPact.OpenParams` with on-chain types. */
export interface OpenParams {
  buyer: Hex;
  seller: Hex;
  cap: bigint;
  nonce: bigint;
  conditionHash: Hex;
  unitPrice: bigint;
  meterKey: Hex;
  silence: number;
  verdictDeadline: bigint;
  settleDeadline: bigint;
}

/** `AeacusPact.PayParams` with on-chain types. */
export interface PayParams {
  buyer: Hex;
  seller: Hex;
  amount: bigint;
  nonce: bigint;
  conditionHash: Hex;
}

/** `AeacusPact.VerdictAttestation` with on-chain types. */
export function attestationStruct(a: VerdictAttestation) {
  return {
    pactId: toBytes32(a.pactId),
    conditionHash: toBytes32(a.conditionHash),
    envelopeHash: toBytes32(a.envelopeHash),
    verdict: VERDICT_CODE[a.verdict],
    amount: BigInt(a.amount),
    issuedAt: BigInt(a.issuedAt),
  };
}

/** A signing context: which deployment on which chain the message is for. */
export interface Deployment {
  chainId: number;
  pactContract: string;
}

export function verdictTypedData(d: Deployment, a: VerdictAttestation) {
  return {
    domain: aeacusDomain(d.chainId, d.pactContract),
    types: { VerdictAttestation: AEACUS_TYPES.VerdictAttestation },
    primaryType: "VerdictAttestation" as const,
    message: attestationStruct(a),
  };
}

export function usageTypedData(d: Deployment, v: UsageVoucher) {
  return {
    domain: aeacusDomain(d.chainId, d.pactContract),
    types: { UsageVoucher: AEACUS_TYPES.UsageVoucher },
    primaryType: "UsageVoucher" as const,
    message: { pactId: toBytes32(v.pactId), units: v.units },
  };
}

export function deliveryTypedData(d: Deployment, pactIdHex: string, bodySha256: string) {
  return {
    domain: aeacusDomain(d.chainId, d.pactContract),
    types: { Delivery: AEACUS_TYPES.Delivery },
    primaryType: "Delivery" as const,
    message: { pactId: toBytes32(pactIdHex), bodySha256: toBytes32(bodySha256) },
  };
}

export function settleTypedData(d: Deployment, pactIdHex: string, actual: bigint, deadline: bigint) {
  return {
    domain: aeacusDomain(d.chainId, d.pactContract),
    types: { SettleAuthorization: AEACUS_TYPES.SettleAuthorization },
    primaryType: "SettleAuthorization" as const,
    message: { pactId: toBytes32(pactIdHex), actual, deadline },
  };
}

export function closeMeterTypedData(d: Deployment, pactIdHex: string, units: number, deadline: bigint) {
  return {
    domain: aeacusDomain(d.chainId, d.pactContract),
    types: { CloseMeterAuthorization: AEACUS_TYPES.CloseMeterAuthorization },
    primaryType: "CloseMeterAuthorization" as const,
    message: { pactId: toBytes32(pactIdHex), units, deadline },
  };
}

/** The digest the verifier signs. Equals `AeacusPact.verdictDigest`. */
export function verdictMessage(d: Deployment, a: VerdictAttestation): Hex {
  return hashTypedData(verdictTypedData(d, a));
}

/** The digest the buyer's meter key signs. Equals `AeacusPact.usageDigest`. */
export function usageMessage(d: Deployment, v: UsageVoucher): Hex {
  return hashTypedData(usageTypedData(d, v));
}

/** The digest a seller's delivery key signs. Equals `AeacusPact.deliveryDigest`. */
export function deliveryMessage(d: Deployment, pactIdHex: string, bodySha256: string): Hex {
  return hashTypedData(deliveryTypedData(d, pactIdHex, bodySha256));
}

// ---------------------------------------------------------------- Permit2

const PERMIT2_BASE_TYPES = {
  TokenPermissions: [
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
  ],
} as const;

export interface Permit2Context {
  chainId: number;
  permit2: string;
  token: string;
  /** The spender Permit2 checks: always the pact contract. */
  pactContract: string;
  /** Permit2 unordered nonce. */
  nonce: bigint;
  /** Unix seconds. */
  deadline: bigint;
}

/** The buyer's one signature for an escrow pact: move `cap` into the pact contract, for exactly these terms. */
export function openPermitTypedData(ctx: Permit2Context, params: OpenParams) {
  return {
    domain: { name: "Permit2", chainId: ctx.chainId, verifyingContract: ctx.permit2 as Hex },
    types: {
      PermitWitnessTransferFrom: [
        { name: "permitted", type: "TokenPermissions" },
        { name: "spender", type: "address" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
        { name: "witness", type: "OpenParams" },
      ],
      ...PERMIT2_BASE_TYPES,
      OpenParams: AEACUS_TYPES.OpenParams,
    },
    primaryType: "PermitWitnessTransferFrom" as const,
    message: {
      permitted: { token: ctx.token as Hex, amount: params.cap },
      spender: ctx.pactContract as Hex,
      nonce: ctx.nonce,
      deadline: ctx.deadline,
      witness: params,
    },
  };
}

/** The buyer's one signature for an exact payment: pay `amount` to the seller, for exactly these terms. */
export function payPermitTypedData(ctx: Permit2Context, params: PayParams) {
  return {
    domain: { name: "Permit2", chainId: ctx.chainId, verifyingContract: ctx.permit2 as Hex },
    types: {
      PermitWitnessTransferFrom: [
        { name: "permitted", type: "TokenPermissions" },
        { name: "spender", type: "address" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
        { name: "witness", type: "PayParams" },
      ],
      ...PERMIT2_BASE_TYPES,
      PayParams: AEACUS_TYPES.PayParams,
    },
    primaryType: "PermitWitnessTransferFrom" as const,
    message: {
      permitted: { token: ctx.token as Hex, amount: params.amount },
      spender: ctx.pactContract as Hex,
      nonce: ctx.nonce,
      deadline: ctx.deadline,
      witness: params,
    },
  };
}

/**
 * A Permit2 nonce derived from the pact id: retries of one purchase reuse one nonce, so a signed payment can
 * settle at most once even if two facilitators race.
 */
export function permit2NonceForPact(pactIdHex: string): bigint {
  return BigInt(toBytes32(pactIdHex));
}

// ---------------------------------------------------------------- receipts

export interface ReceiptLeafInput {
  pactId: string;
  transition: Transition | number;
  /** Base units. */
  toSeller: bigint | string;
  /** Base units. */
  toBuyer: bigint | string;
  envelopeHash?: string | null;
  /** Unix seconds of the transition's block. */
  timestamp: number | bigint;
}

function uintBytes(value: bigint, bytes: number): Buffer {
  if (value < 0n || value >= 1n << BigInt(bytes * 8)) throw new Error(`value ${value} does not fit in ${bytes} bytes`);
  return Buffer.from(value.toString(16).padStart(bytes * 2, "0"), "hex");
}

/**
 * `sha256("aeacus-receipt-v1" ‖ pactId ‖ uint32 transition ‖ uint256 toSeller ‖ uint256 toBuyer ‖
 * envelopeHash|0 ‖ uint64 timestamp)`. Equals `AeacusReceiptAnchor.receiptLeaf`.
 */
export function receiptLeaf(input: ReceiptLeafInput): string {
  const code = typeof input.transition === "number" ? input.transition : TRANSITION_CODE[input.transition];
  return createHash("sha256")
    .update(
      Buffer.concat([
        Buffer.from(RECEIPT_DOMAIN, "utf8"),
        Buffer.from(fromBytes32(input.pactId), "hex"),
        uintBytes(BigInt(code), 4),
        uintBytes(BigInt(input.toSeller), 32),
        uintBytes(BigInt(input.toBuyer), 32),
        input.envelopeHash ? Buffer.from(fromBytes32(input.envelopeHash), "hex") : Buffer.alloc(32),
        uintBytes(BigInt(input.timestamp), 8),
      ]),
    )
    .digest("hex");
}
