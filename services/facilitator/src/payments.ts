/**
 * Verification and settlement of the `pact` and `pact-exact` x402 schemes (ARCHITECTURE §6.4).
 *
 * `verify` answers whether settling would succeed and move exactly what the seller asked for, to exactly
 * the right place, under exactly the seller's terms; it moves nothing. `settle` runs the same checks again
 * and then sends the buyer's signed transfer: into escrow (`openWithPermit2`) or to the seller
 * (`payWithPermit2`). The facilitator pays the gas and is never a party.
 */
import {
  AeacusExtraSchema,
  caip2,
  conditionHash,
  ExactPayloadSchema,
  isTypedSignatureBy,
  openParamsFromWire,
  openPermitTypedData,
  PactPayloadSchema,
  pactId as derivePactId,
  payParamsFromWire,
  payPermitTypedData,
  PERMIT_TYPES,
  SCHEMES,
  sameAddress,
  SILENCE_CODE,
  toUnits,
  type AeacusExtra,
  type AeacusSettleExtension,
  type ApprovalOnWire,
  type OpenParams,
  type PayParams,
} from "@aeacus/core";
import {
  aeacusPactAbi,
  erc20Abi,
  isPermit2NonceFree,
  readPact,
  resolvePermitDomain,
  revertErrorName,
  ZERO_ADDRESS,
} from "@aeacus/contracts-client";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { decodeEventLog, parseSignature, type Account, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import type { FacilitatorConfig } from "./config.ts";

/**
 * Every transaction the relayer sends is capped: a call whose signature check runs in a contract wallet (ERC-1271)
 * could pass simulation and then burn the whole block's gas on-chain. Aeacus calls use well under this.
 */
export const TX_GAS_LIMIT = 600_000n;
/** How long to wait for a receipt before giving up the send queue, so one stuck transaction cannot halt it. */
export const RECEIPT_TIMEOUT_MS = 120_000;

export interface FacilitatorContext {
  config: FacilitatorConfig;
  publicClient: PublicClient;
  wallet: WalletClient<Transport, Chain, Account>;
  /** Serializes the relayer's transactions so nonces never collide. */
  send<T>(fn: () => Promise<T>): Promise<T>;
}

type Checked =
  | {
      ok: true;
      kind: "pact" | "pact-exact";
      buyer: Hex;
      pactId: string;
      call: { functionName: "openWithPermit2"; args: readonly [OpenParams, bigint, bigint, Hex] } | { functionName: "payWithPermit2"; args: readonly [PayParams, bigint, bigint, Hex] };
      approval?: ApprovalOnWire;
    }
  | { ok: false; reason: string; payer?: string };

const U64 = 1n << 64n;

const fail = (reason: string, payer?: string): Checked => ({ ok: false, reason, ...(payer ? { payer } : {}) });

/** Every check a payment must pass before anything is sent. */
export async function checkPayment(ctx: FacilitatorContext, payload: PaymentPayload, req: PaymentRequirements): Promise<Checked> {
  const { config, publicClient } = ctx;
  if (req.scheme !== SCHEMES.escrow && req.scheme !== SCHEMES["exact-refund"]) return fail("unsupported_scheme");
  if (payload.accepted && (payload.accepted.scheme !== req.scheme || payload.accepted.network !== req.network)) {
    return fail("payment_does_not_match_requirements");
  }
  if (req.network !== caip2(config.chainId)) return fail("unsupported_network");
  if (!sameAddress(req.asset, config.usdc)) return fail("unsupported_asset");

  const extraParsed = AeacusExtraSchema.safeParse(req.extra?.aeacus);
  if (!extraParsed.success) return fail("invalid_aeacus_terms");
  const terms: AeacusExtra = extraParsed.data;
  if (!sameAddress(terms.pactContract, config.pactContract)) return fail("unsupported_pact_contract");
  if (terms.chainId !== config.chainId) return fail("unsupported_network");
  const expectedScheme = SCHEMES[terms.mode];
  if (expectedScheme !== req.scheme) return fail("scheme_does_not_match_mode");
  const condHash = `0x${conditionHash(terms.condition)}` as Hex;

  const latest = await publicClient.getBlock();
  const now = latest.timestamp;
  const relayer = ctx.wallet.account.address;

  let buyer: Hex;
  let amount: bigint;
  let nonce: bigint;
  let seller: Hex;
  let paramsCondition: Hex;
  let permitTd;
  let call: Extract<Checked, { ok: true }>["call"];
  let permit: { nonce: string; deadline: string; signature: string };
  let approval: ApprovalOnWire | undefined;

  if (req.scheme === SCHEMES.escrow) {
    const parsed = PactPayloadSchema.safeParse(payload.payload);
    if (!parsed.success) return fail("invalid_payload");
    const p = openParamsFromWire(parsed.data.params);
    if (p.nonce >= U64 || p.verdictDeadline >= U64 || p.settleDeadline >= U64) return fail("invalid_payload");
    ({ permit, approval } = parsed.data);
    buyer = p.buyer;
    if (BigInt(permit.deadline) <= now) return fail("payment_expired", buyer);
    seller = p.seller;
    amount = p.cap;
    nonce = p.nonce;
    paramsCondition = p.conditionHash;

    const contractVerifier = await publicClient.readContract({ address: config.pactContract as Hex, abi: aeacusPactAbi, functionName: "verifier" });
    if (!sameAddress(contractVerifier, terms.verifier)) return fail("verifier_does_not_match_contract", p.buyer);
    if (p.silence !== SILENCE_CODE[terms.silence ?? "refund"]) return fail("silence_does_not_match_terms", buyer);
    if (terms.meter) {
      if (p.unitPrice !== toUnits(terms.meter.unitPrice) || sameAddress(p.meterKey, ZERO_ADDRESS)) return fail("meter_does_not_match_terms", buyer);
    } else if (p.unitPrice !== 0n || !sameAddress(p.meterKey, ZERO_ADDRESS)) {
      return fail("meter_does_not_match_terms", buyer);
    }
    const deadlines = terms.deadlines;
    if (!deadlines || deadlines.settleSeconds <= deadlines.verdictSeconds) return fail("invalid_aeacus_terms", buyer);
    const slack = BigInt(config.deadlineSlackSeconds + req.maxTimeoutSeconds);
    const verdictIn = p.verdictDeadline - now;
    if (verdictIn < BigInt(deadlines.verdictSeconds) - slack || verdictIn > BigInt(deadlines.verdictSeconds) + slack) {
      return fail("verdict_deadline_does_not_match_terms", buyer);
    }
    if (p.settleDeadline - p.verdictDeadline !== BigInt(deadlines.settleSeconds - deadlines.verdictSeconds)) {
      return fail("settle_deadline_does_not_match_terms", buyer);
    }
    // A payment usable late in the verdict window would let whoever holds it open the pact too late for a verdict.
    if (BigInt(permit.deadline) > p.verdictDeadline - BigInt(Math.floor(deadlines.verdictSeconds / 2))) {
      return fail("payment_outlives_verdict_window", buyer);
    }
    permitTd = openPermitTypedData(
      { chainId: config.chainId, permit2: config.permit2, token: config.usdc, pactContract: config.pactContract, nonce: BigInt(permit.nonce), deadline: BigInt(permit.deadline) },
      p,
    );
    call = { functionName: "openWithPermit2", args: [p, BigInt(permit.nonce), BigInt(permit.deadline), permit.signature as Hex] as const };
  } else {
    const parsed = ExactPayloadSchema.safeParse(payload.payload);
    if (!parsed.success) return fail("invalid_payload");
    const p = payParamsFromWire(parsed.data.params);
    if (p.nonce >= U64) return fail("invalid_payload");
    ({ permit, approval } = parsed.data);
    buyer = p.buyer;
    if (BigInt(permit.deadline) <= now) return fail("payment_expired", buyer);
    seller = p.seller;
    amount = p.amount;
    nonce = p.nonce;
    paramsCondition = p.conditionHash;
    permitTd = payPermitTypedData(
      { chainId: config.chainId, permit2: config.permit2, token: config.usdc, pactContract: config.pactContract, nonce: BigInt(permit.nonce), deadline: BigInt(permit.deadline) },
      p,
    );
    call = { functionName: "payWithPermit2", args: [p, BigInt(permit.nonce), BigInt(permit.deadline), permit.signature as Hex] as const };
  }

  if (!sameAddress(seller, req.payTo)) return fail("seller_does_not_match_pay_to", buyer);
  if (amount !== BigInt(req.amount)) return fail("amount_does_not_match", buyer);
  if (paramsCondition !== condHash) return fail("condition_hash_mismatch", buyer);
  if (sameAddress(buyer, seller)) return fail("self_dealing", buyer);
  if (sameAddress(buyer, relayer) || sameAddress(seller, relayer)) return fail("facilitator_is_a_party", buyer);
  if (BigInt(permit.deadline) <= now) return fail("payment_expired", buyer);

  // The signature must be the buyer's. A contract wallet (ERC-1271) can't be recovered off-chain; Permit2
  // checks it on-chain during the simulation below.
  const buyerIsContract = ((await publicClient.getCode({ address: buyer })) ?? "0x") !== "0x";
  if (!buyerIsContract && !(await isTypedSignatureBy(permitTd as never, permit.signature, buyer))) {
    return fail("invalid_signature", buyer);
  }

  const id = derivePactId({ chainId: config.chainId, pactContract: config.pactContract, buyer, seller, nonce, conditionHash: paramsCondition });
  if (await readPact(publicClient, config.pactContract, id)) return fail("pact_already_exists", buyer);
  if (!(await isPermit2NonceFree(publicClient, config.permit2, buyer, BigInt(permit.nonce)))) return fail("permit_nonce_used", buyer);

  const [balance, allowance] = await Promise.all([
    publicClient.readContract({ address: config.usdc as Hex, abi: erc20Abi, functionName: "balanceOf", args: [buyer] }),
    publicClient.readContract({ address: config.usdc as Hex, abi: erc20Abi, functionName: "allowance", args: [buyer, config.permit2 as Hex] }),
  ]);
  if (balance < amount) return fail("insufficient_funds", buyer);

  if (allowance < amount) {
    // First payment from this buyer: it must carry a gasless approval of Permit2.
    if (!approval) return fail("permit2_allowance_missing", buyer);
    if (BigInt(approval.value) < amount) return fail("approval_too_small", buyer);
    if (BigInt(approval.deadline) <= now) return fail("approval_expired", buyer);
    if (buyerIsContract) return fail("approval_needs_an_eoa", buyer);
    const tokenNonce = await publicClient.readContract({ address: config.usdc as Hex, abi: erc20Abi, functionName: "nonces", args: [buyer] });
    const domain = await resolvePermitDomain(publicClient, config.usdc, config.chainId);
    const ok = await isTypedSignatureBy(
      {
        domain,
        types: PERMIT_TYPES,
        primaryType: "Permit",
        message: { owner: buyer, spender: config.permit2 as Hex, value: BigInt(approval.value), nonce: tokenNonce, deadline: BigInt(approval.deadline) },
      } as never,
      approval.signature,
      buyer,
    );
    if (!ok) return fail("invalid_approval_signature", buyer);
  } else {
    // Everything else (balances, Permit2's own checks, the contract's rules) is checked by simulating.
    try {
      await publicClient.simulateContract({ address: config.pactContract as Hex, abi: aeacusPactAbi, account: ctx.wallet.account, ...call } as never);
    } catch (err) {
      return fail(`simulation_failed${revertErrorName(err) ? `: ${revertErrorName(err)}` : ""}`, buyer);
    }
  }

  return { ok: true, kind: req.scheme as "pact" | "pact-exact", buyer, pactId: id, call, ...(approval && allowance < amount ? { approval } : {}) };
}

export async function verifyPayment(ctx: FacilitatorContext, payload: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse> {
  const checked = await checkPayment(ctx, payload, req);
  if (!checked.ok) return { isValid: false, invalidReason: checked.reason, ...(checked.payer ? { payer: checked.payer } : {}) };
  return { isValid: true, payer: checked.buyer, extra: { aeacus: { pactId: checked.pactId } } };
}

const inFlight = new Set<string>();

export async function settlePayment(ctx: FacilitatorContext, payload: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse> {
  const network = req.network;
  const checked = await checkPayment(ctx, payload, req);
  if (!checked.ok) return { success: false, errorReason: checked.reason, transaction: "", network, ...(checked.payer ? { payer: checked.payer } : {}) };
  if (inFlight.has(checked.pactId)) return { success: false, errorReason: "settlement_in_progress", transaction: "", network, payer: checked.buyer };
  inFlight.add(checked.pactId);
  try {
    const { config, publicClient, wallet } = ctx;
    if (checked.approval) {
      const sig = parseSignature(checked.approval.signature as Hex);
      try {
        await ctx.send(async () => {
          const hash = await wallet.writeContract({
            gas: TX_GAS_LIMIT,
            address: config.usdc as Hex,
            abi: erc20Abi,
            functionName: "permit",
            args: [checked.buyer, config.permit2 as Hex, BigInt(checked.approval!.value), BigInt(checked.approval!.deadline), Number(sig.v ?? BigInt(27 + (sig.yParity ?? 0))), sig.r, sig.s],
          });
          await publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
        });
      } catch {
        // Someone may have submitted the same permit first; what matters is the allowance it leaves.
      }
      const allowance = await publicClient.readContract({ address: config.usdc as Hex, abi: erc20Abi, functionName: "allowance", args: [checked.buyer, config.permit2 as Hex] });
      const needed = checked.call.functionName === "openWithPermit2" ? checked.call.args[0].cap : checked.call.args[0].amount;
      if (allowance < needed) return { success: false, errorReason: "approval_failed", transaction: "", network, payer: checked.buyer };
    }

    const receipt = await ctx.send(async () => {
      const { request } = await publicClient.simulateContract({ address: config.pactContract as Hex, abi: aeacusPactAbi, account: wallet.account, ...checked.call } as never);
      const hash = await wallet.writeContract({ ...(request as object), gas: TX_GAS_LIMIT } as never);
      return publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
    });
    if (receipt.status !== "success") {
      return { success: false, errorReason: "transaction_reverted", transaction: receipt.transactionHash, network, payer: checked.buyer };
    }
    // The contract's own event names the pact; it must be the one checked.
    const event = receipt.logs
      .filter((l) => sameAddress(l.address, config.pactContract))
      .map((l) => {
        try {
          return decodeEventLog({ abi: aeacusPactAbi, data: l.data, topics: l.topics });
        } catch {
          return undefined;
        }
      })
      .find((e) => e?.eventName === "Opened" || e?.eventName === "Paid");
    const eventPactId = event && "pactId" in event.args ? (event.args.pactId as string).slice(2).toLowerCase() : undefined;
    if (eventPactId !== checked.pactId) {
      return { success: false, errorReason: "unexpected_pact_event", transaction: receipt.transactionHash, network, payer: checked.buyer };
    }
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    const aeacus: AeacusSettleExtension = { pactId: checked.pactId, timestamp: Number(block.timestamp), blockNumber: receipt.blockNumber.toString() };
    return { success: true, transaction: receipt.transactionHash, network, payer: checked.buyer, extensions: { aeacus } };
  } catch (err) {
    const name = revertErrorName(err);
    return { success: false, errorReason: name ? `transaction_failed: ${name}` : "transaction_failed", transaction: "", network, payer: checked.buyer };
  } finally {
    inFlight.delete(checked.pactId);
  }
}
