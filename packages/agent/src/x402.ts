/**
 * Built-in x402 payments for the agent (ROADMAP K-08, K-09).
 *
 * Both Aeacus schemes are one EIP-712 signature by the agent's wallet: a Permit2 `PermitWitnessTransferFrom`
 * whose witness is the full pact terms (`pact`: the cap into escrow; `pact-exact`: the price to the seller).
 * The facilitator submits it and pays the gas, so the agent needs no HYPE. A wallet that has never paid
 * through Permit2 also signs a gasless EIP-2612 approval of Permit2, which the facilitator submits first.
 */
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload } from "@x402/core/types";
import { signPayment, type NetworkConfig, type SignedPayment } from "@aeacus/core";
import { erc20Abi, MAX_UINT256, publicClientFor, resolvePermitDomain } from "@aeacus/contracts-client";
import type { Wallet } from "@aeacus/adapters";
import type { PublicClient } from "viem";
import type { PaymentProvider, PaymentRequest } from "./buy.ts";

export interface X402PaymentOptions {
  wallet: Wallet;
  network: NetworkConfig;
  /** Reads allowances and the chain clock. Default: `network.rpcUrl`. */
  publicClient?: PublicClient;
  /**
   * The Permit2 allowance a first approval grants. Default: unlimited, so later payments need no approval.
   * Pass the payment amount to approve exactly what each first payment needs (every later payment then
   * carries a fresh approval).
   */
  approvalValue?: "unlimited" | "exact";
}

/** Signs the payment for `request`, with an approval when the wallet's Permit2 allowance is too low. */
export async function signPaymentFor(options: X402PaymentOptions, request: PaymentRequest): Promise<SignedPayment> {
  const client = options.publicClient ?? publicClientFor(options.network.chainId, options.network.rpcUrl);
  const owner = options.wallet.address();
  const token = options.network.usdc as `0x${string}`;
  const permit2 = options.network.permit2 as `0x${string}`;
  const amount = BigInt(request.requirement.amount);
  const [allowance, block] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, permit2] }),
    client.getBlock({ blockTag: "latest" }),
  ]);
  let approval;
  if (allowance < amount) {
    const [domain, tokenNonce] = await Promise.all([
      resolvePermitDomain(client, token, options.network.chainId),
      client.readContract({ address: token, abi: erc20Abi, functionName: "nonces", args: [owner] }),
    ]);
    approval = { domain, tokenNonce, value: options.approvalValue === "exact" ? amount : MAX_UINT256 };
  }
  return signPayment({
    signer: options.wallet.signer,
    requirement: request.requirement,
    idempotencyKey: request.idempotencyKey,
    now: Number(block.timestamp),
    permit2,
    ...(request.meterKey ? { meterKey: request.meterKey } : {}),
    ...(approval ? { approval } : {}),
  });
}

/** The built-in payment provider: the x402 `PAYMENT-SIGNATURE` header for the requirement the agent chose. */
export function x402Payment(options: X402PaymentOptions): PaymentProvider {
  return {
    async pay(request) {
      const signed = await signPaymentFor(options, request);
      if (signed.pactId !== request.pactId) throw new Error(`signed payment is for pact ${signed.pactId}, expected ${request.pactId}`);
      const payload: PaymentPayload = {
        x402Version: request.paymentRequired.x402Version,
        ...(request.paymentRequired.resource ? { resource: request.paymentRequired.resource } : {}),
        accepted: request.requirement,
        payload: signed.payload as unknown as Record<string, unknown>,
      };
      return { headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) }, signed };
    },
  };
}
