/**
 * Building and signing a buyer's x402 payment for the `pact` (escrow) and `pact-exact` schemes. Pure: the
 * caller supplies the clock and, for a first payment, the token's permit domain and nonce. `@aeacus/agent`
 * wraps this with chain reads; the facilitator checks exactly what this produces.
 */
import type { Hex, TypedDataDomain } from "viem";
import { toUnits } from "./amounts.ts";
import { conditionHash, nonceFromIdempotencyKey, openPermitTypedData, pactId, payPermitTypedData, permit2NonceForPact, SILENCE_CODE, toBytes32, type OpenParams, type PayParams } from "./hashing.ts";
import { chainIdFromCaip2 } from "./network.ts";
import { AeacusExtraSchema, SCHEMES, sameAddress, type AeacusExtra } from "./schemas.ts";
import type { TypedDataSigner } from "./signing.ts";
import { openParamsToWire, payParamsToWire, PERMIT_TYPES, type ApprovalOnWire, type ExactPayload, type PactPayload } from "./x402.ts";

const ZERO = "0x0000000000000000000000000000000000000000" as const;

/** The parts of an x402 `PaymentRequirements` a payment is built from. */
export interface PaymentRequirement {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

export interface SignPaymentOptions {
  signer: TypedDataSigner;
  requirement: PaymentRequirement;
  /** The same key always gives the same pact (and Permit2 nonce), so a retry can never pay twice. */
  idempotencyKey: string;
  /** Unix seconds; use the chain's latest block time. */
  now: number;
  permit2: string;
  /** Metered pacts: the address of the buyer's meter key, which signs usage vouchers. */
  meterKey?: string;
  /**
   * Include a gasless EIP-2612 approval of Permit2 (first payment from a wallet whose Permit2 allowance is
   * too low). `value` defaults to the payment amount.
   */
  approval?: { domain: TypedDataDomain; tokenNonce: bigint; value?: bigint; deadline?: number };
}

export interface SignedPayment {
  payload: PactPayload | ExactPayload;
  pactId: string;
  terms: AeacusExtra;
  params: OpenParams | PayParams;
}

/** Reads and checks `extra.aeacus` of a requirement. Throws with the reason when it is not usable. */
export function aeacusTermsOf(requirement: PaymentRequirement): AeacusExtra {
  const parsed = AeacusExtraSchema.safeParse(requirement.extra?.aeacus);
  if (!parsed.success) throw new Error(`requirement carries no valid extra.aeacus: ${parsed.error.issues[0]?.message ?? "invalid"}`);
  const terms = parsed.data;
  if (SCHEMES[terms.mode] !== requirement.scheme) throw new Error(`scheme ${requirement.scheme} does not match mode ${terms.mode}`);
  if (chainIdFromCaip2(requirement.network) !== terms.chainId) throw new Error(`network ${requirement.network} does not match chain ${terms.chainId}`);
  if (terms.mode === "escrow" && !terms.deadlines) throw new Error("escrow terms need deadlines");
  return terms;
}

export async function signPayment(opts: SignPaymentOptions): Promise<SignedPayment> {
  const { signer, requirement: req, now } = opts;
  const terms = aeacusTermsOf(req);
  const buyer = signer.address;
  const seller = req.payTo as Hex;
  if (sameAddress(buyer, seller)) throw new Error("buyer and seller are the same address");
  const amount = BigInt(req.amount);
  if (amount <= 0n) throw new Error("amount must be positive");
  const cond = conditionHash(terms.condition);
  const nonce = nonceFromIdempotencyKey(opts.idempotencyKey);
  const id = pactId({ chainId: terms.chainId, pactContract: terms.pactContract, buyer, seller, nonce, conditionHash: cond });
  // Escrow: the signed payment must be used within half the verdict window. Anyone holding it (the seller too)
  // could otherwise open the pact just before its verdict deadline, leaving the verifier no time; with
  // `silence: pay` that would pay the seller with no verdict at all.
  const permitSeconds =
    terms.mode === "escrow" && terms.deadlines
      ? Math.max(1, Math.min(req.maxTimeoutSeconds, Math.floor(terms.deadlines.verdictSeconds / 2)))
      : req.maxTimeoutSeconds;
  const ctx = {
    chainId: terms.chainId,
    permit2: opts.permit2,
    token: req.asset,
    pactContract: terms.pactContract,
    nonce: permit2NonceForPact(id),
    deadline: BigInt(now + permitSeconds),
  };

  let approval: ApprovalOnWire | undefined;
  if (opts.approval) {
    const value = opts.approval.value ?? amount;
    const deadline = BigInt(opts.approval.deadline ?? now + req.maxTimeoutSeconds);
    const signature = await signer.signTypedData({
      domain: opts.approval.domain,
      types: PERMIT_TYPES,
      primaryType: "Permit",
      message: { owner: buyer, spender: opts.permit2 as Hex, value, nonce: opts.approval.tokenNonce, deadline },
    });
    approval = { value: value.toString(), deadline: deadline.toString(), signature };
  }

  if (terms.mode === "escrow") {
    const d = terms.deadlines!;
    if (terms.meter && !opts.meterKey) throw new Error("metered terms need a meter key");
    const verdictDeadline = BigInt(now + d.verdictSeconds);
    const params: OpenParams = {
      buyer,
      seller,
      cap: amount,
      nonce,
      conditionHash: toBytes32(cond),
      unitPrice: terms.meter ? toUnits(terms.meter.unitPrice) : 0n,
      meterKey: (terms.meter ? opts.meterKey : ZERO) as Hex,
      silence: SILENCE_CODE[terms.silence ?? "refund"],
      verdictDeadline,
      settleDeadline: verdictDeadline + BigInt(d.settleSeconds - d.verdictSeconds),
    };
    const signature = await signer.signTypedData(openPermitTypedData(ctx, params));
    const payload: PactPayload = {
      params: openParamsToWire(params),
      permit: { nonce: ctx.nonce.toString(), deadline: ctx.deadline.toString(), signature },
      ...(approval ? { approval } : {}),
    };
    return { payload, pactId: id, terms, params };
  }

  const params: PayParams = { buyer, seller, amount, nonce, conditionHash: toBytes32(cond) };
  const signature = await signer.signTypedData(payPermitTypedData(ctx, params));
  const payload: ExactPayload = {
    params: payParamsToWire(params),
    permit: { nonce: ctx.nonce.toString(), deadline: ctx.deadline.toString(), signature },
    ...(approval ? { approval } : {}),
  };
  return { payload, pactId: id, terms, params };
}
