/**
 * Metered pacts: keeps the buyer's latest usage voucher per pact and closes the meter with it. The voucher is
 * an EIP-712 `UsageVoucher(pactId, units)` signed by the meter key the buyer named when opening the pact;
 * the contract pays `units × unitPrice` (at most the cap) to the seller and returns the rest.
 */
import { closeMeterTypedData, isTypedSignatureBy, usageTypedData, type Deployment, type TypedDataSigner } from "@aeacus/core";
import { aeacusPactAbi } from "@aeacus/contracts-client";
import { submitPactCall, type PactSubmitOptions } from "@aeacus/contracts-client/submit";
import { sendContractCall, type SellerChain } from "../chain.ts";

export interface StoredMeterVoucher {
  pactId: string;
  units: number;
  signature: string;
  meterKey: string;
  receivedAt: number;
}

export interface MeterHookOptions {
  deployment: Deployment;
  /** Close directly: the seller's wallet sends `closeMeter` and pays the gas. */
  chain?: SellerChain;
  /** Close through the facilitator, which pays the gas; `signer` is the seller's payout key. */
  facilitator?: PactSubmitOptions & { signer: TypedDataSigner };
  /** How long a close authorization stays valid. Default 600 s. */
  authorizationSeconds?: number;
  now?: () => number;
}

export interface CloseMeterResult {
  closed: boolean;
  pactId: string;
  units: number;
  txHash?: string;
  error?: string;
}

export class MeterHook {
  private readonly vouchers = new Map<string, StoredMeterVoucher>();

  constructor(private readonly options: MeterHookOptions) {}

  /**
   * Checks and keeps a usage voucher: it must be signed by the pact's meter key, and units only ever grow.
   * `meterKey` must come from the pact on chain (`readPact(...).meterKey`), never from the request.
   */
  async onUsageVoucher(pactId: string, voucher: { units: number; signature: string }, meterKey: string): Promise<StoredMeterVoucher> {
    const { units, signature } = voucher;
    if (!Number.isInteger(units) || units < 0 || units > 4_294_967_295) throw new Error("units must be a uint32");
    const ok = await isTypedSignatureBy(usageTypedData(this.options.deployment, { pactId, units }), signature, meterKey);
    if (!ok) throw new Error(`invalid usage voucher signature for pact ${pactId}`);
    const existing = this.vouchers.get(pactId);
    if (existing && units <= existing.units) throw new Error(`voucher units must strictly increase: received ${units}, current is ${existing.units}`);
    const stored: StoredMeterVoucher = { pactId, units, signature, meterKey, receivedAt: Date.now() };
    this.vouchers.set(pactId, stored);
    return stored;
  }

  getLatestVoucher(pactId: string): StoredMeterVoucher | undefined {
    return this.vouchers.get(pactId);
  }

  /** Closes the meter with the latest voucher. */
  async closeMeter(pactId: string): Promise<CloseMeterResult> {
    const latest = this.vouchers.get(pactId);
    if (!latest) throw new Error(`no usage voucher for pact ${pactId}`);
    const { deployment, chain, facilitator } = this.options;
    try {
      if (chain) {
        const sent = await sendContractCall(chain, {
          address: deployment.pactContract,
          abi: aeacusPactAbi,
          functionName: "closeMeter",
          args: [`0x${pactId}`, latest.units, latest.signature],
        });
        return { closed: true, pactId, units: latest.units, txHash: sent.txHash };
      }
      if (!facilitator) throw new Error("closing a meter needs chain or facilitator options");
      const now = this.options.now?.() ?? Math.floor(Date.now() / 1000);
      const deadline = BigInt(now + (this.options.authorizationSeconds ?? 600));
      const { signer, ...submit } = facilitator;
      const signature = await signer.signTypedData(closeMeterTypedData(deployment, pactId, latest.units, deadline));
      const sent = await submitPactCall(
        { function: "closeMeterBySig", pactId, units: latest.units, voucherSignature: latest.signature, deadline: Number(deadline), signature },
        submit,
      );
      return { closed: true, pactId, units: latest.units, txHash: sent.transaction };
    } catch (err) {
      return { closed: false, pactId, units: latest.units, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

export function createMeterHook(options: MeterHookOptions): MeterHook {
  return new MeterHook(options);
}
