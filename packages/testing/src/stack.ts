/**
 * `startLocalStack()`: a devchain plus the real Aeacus facilitator, served over HTTP on 127.0.0.1, with a
 * funded relayer. Sellers and agents talk to it exactly as they would to Elysium and a hosted facilitator.
 */
import type { AddressInfo } from "node:net";
import { serve, type ServerType } from "@hono/node-server";
import { encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { caip2, signPayment, type PaymentRequirement, type SignedPayment } from "@aeacus/core";
import { erc20Abi, MAX_UINT256, resolvePermitDomain } from "@aeacus/contracts-client";
import { createFacilitatorApp, type FacilitatorConfig } from "@aeacus/facilitator";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createDevchain, type Devchain, type DevchainOptions } from "./devchain.ts";

export interface LocalStack {
  chain: Devchain;
  facilitatorUrl: string;
  facilitatorConfig: FacilitatorConfig;
  /** `eip155:31337`. */
  network: string;
  /** The env a seller or agent process needs to use this stack (RPC served on demand by `serveRpc`). */
  env(rpcUrl: string): Record<string, string>;
  /** Signs an x402 payment for `requirement` as `key` and returns the `PAYMENT-SIGNATURE` header value. */
  paymentHeader(key: Hex, requirement: PaymentRequirements | PaymentRequirement, opts?: { idempotencyKey?: string; meterKey?: string }): Promise<{ header: string; signed: SignedPayment }>;
  close(): Promise<void>;
}

export interface LocalStackOptions extends DevchainOptions {
  facilitatorApiKeys?: string[];
  /** The facilitator's port on 127.0.0.1. Default: any free port. */
  facilitatorPort?: number;
}

export async function startLocalStack(options: LocalStackOptions = {}): Promise<LocalStack> {
  const chain = await createDevchain(options);
  const relayer = privateKeyToAccount(generatePrivateKey());
  await chain.setGas(relayer.address);
  const facilitatorConfig: FacilitatorConfig = {
    network: "local",
    chainId: chain.chainId,
    rpcUrl: "http://127.0.0.1",
    usdc: chain.addresses.usdc,
    permit2: chain.addresses.permit2,
    pactContract: chain.addresses.pactContract,
    relayer,
    apiKeys: options.facilitatorApiKeys ?? [],
    deadlineSlackSeconds: 120,
    submitsPerMinute: 10_000,
    port: 0,
  };
  const app = createFacilitatorApp({ config: facilitatorConfig, transport: chain.transport });
  const server: ServerType = await new Promise((resolve) => {
    const s = serve({ fetch: app.fetch, port: options.facilitatorPort ?? 0, hostname: "127.0.0.1" }, () => resolve(s));
  });
  const facilitatorUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const network = caip2(chain.chainId);

  return {
    chain,
    facilitatorUrl,
    facilitatorConfig,
    network,
    env: (rpcUrl) => ({
      AEACUS_NETWORK: "local",
      ELYSIUM_RPC_URL: rpcUrl,
      USDC_ADDRESS: chain.addresses.usdc,
      PERMIT2_ADDRESS: chain.addresses.permit2,
      PACT_CONTRACT_ADDRESS: chain.addresses.pactContract,
      REFUND_VAULT_ADDRESS: chain.addresses.refundVault,
      RECEIPT_ANCHOR_ADDRESS: chain.addresses.receiptAnchor,
      SELLER_REGISTRY_ADDRESS: chain.addresses.sellerRegistry,
      VERIFIER_ADDRESS: chain.verifier,
      FACILITATOR_URL: facilitatorUrl,
    }),
    async paymentHeader(key, requirement, opts = {}) {
      const signer = privateKeyToAccount(key);
      const amount = BigInt(requirement.amount);
      const allowance = await chain.publicClient.readContract({ address: chain.addresses.usdc, abi: erc20Abi, functionName: "allowance", args: [signer.address, chain.addresses.permit2] });
      const approval =
        allowance < amount
          ? {
              domain: await resolvePermitDomain(chain.publicClient, chain.addresses.usdc, chain.chainId),
              tokenNonce: await chain.publicClient.readContract({ address: chain.addresses.usdc, abi: erc20Abi, functionName: "nonces", args: [signer.address] }),
              value: MAX_UINT256,
            }
          : undefined;
      const signed = await signPayment({
        signer,
        requirement,
        idempotencyKey: opts.idempotencyKey ?? crypto.randomUUID(),
        now: await chain.now(),
        permit2: chain.addresses.permit2,
        ...(opts.meterKey ? { meterKey: opts.meterKey } : {}),
        ...(approval ? { approval } : {}),
      });
      const payload: PaymentPayload = { x402Version: 2, accepted: requirement as PaymentRequirements, payload: signed.payload as unknown as Record<string, unknown> };
      return { header: encodePaymentSignatureHeader(payload), signed };
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await chain.close();
    },
  };
}
