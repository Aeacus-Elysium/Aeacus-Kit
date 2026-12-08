/** Route options → behavior. ARCHITECTURE §6.3. */
import { caip2, digestSignerFromKey, EvmAddress, NETWORKS, type DigestSigner, type Mode, type NetworkName, type Silence } from "@aeacus/core";
import { defaultDeliveryLedger, type DeliveryLedger } from "./challenge.ts";

export interface PactRouteOptions<Req = unknown> {
  mode: Mode;
  /** Decimal USDC amount (the cap, for escrow). */
  price: string;
  asset: "USDC";
  /** Condition template; the buyer freezes it before paying. */
  condition: (req: Req) => Record<string, unknown>;
  /** Below this amount: receipt only, no verification. */
  verify?: { minAmount: string };
  /** Escrow only. Default "refund". */
  silence?: Silence;
  /** Escrow only. Seconds from open; default per condition kind. */
  deadlines?: { verdictSeconds: number; settleSeconds: number };
  /** Exact-refund: how long after payment the seller's refund vault may refund it. */
  refundWindowSeconds: number;
  /** Escrow only. */
  meter?: { unit: string; unitPrice: string };
}

/**
 * Default deadlines per condition kind, in seconds from open. Deterministic rules answer in under a
 * millisecond and the model's p95 is about 2.5 s, so 10 minutes for the verdict is a wide margin for
 * retries; the extra 50 minutes before the settle deadline leave room to settle or dispute.
 */
export const DEFAULT_DEADLINES_BY_KIND: Record<string, { verdictSeconds: number; settleSeconds: number }> = {
  "document.translation": { verdictSeconds: 600, settleSeconds: 3600 },
};

export const DEFAULT_DEADLINES = { verdictSeconds: 600, settleSeconds: 3600 } as const;

export function resolveDeadlines(
  deadlines?: { verdictSeconds: number; settleSeconds: number },
  kind?: string,
): { verdictSeconds: number; settleSeconds: number } {
  if (deadlines) return deadlines;
  if (kind && DEFAULT_DEADLINES_BY_KIND[kind]) return DEFAULT_DEADLINES_BY_KIND[kind]!;
  return DEFAULT_DEADLINES;
}

export interface SellerConfig {
  /** `elysium`, `elysium-testnet` or `local`. Env: `AEACUS_NETWORK`. */
  network?: NetworkName;
  /** Chain id; must match `network`. Env: `CHAIN_ID` (optional). */
  chainId?: number;
  /** Where payments go (the 402's `payTo`). Env: `SELLER_ADDRESS`. */
  sellerAddress?: string;
  /** Private key (32-byte hex) that signs `X-Aeacus-Delivery`. Env: `SELLER_DELIVERY_KEY`. Not the payout key. */
  deliveryKey?: string;
  /** The verifier the seller names in its terms. Must be the pact contract's verifier. Env: `VERIFIER_ADDRESS`. */
  verifierAddress?: string;
  /** Env: `VERIFIER_URL`. */
  verifierUrl?: string;
  /** The payment token. Env: `USDC_ADDRESS`. */
  usdc?: string;
  /** The `AeacusPact` contract; both modes pay through it. Env: `PACT_CONTRACT_ADDRESS`. */
  pactContract?: string;
  /** Exact-refund: the `AeacusRefundVault` holding the seller's refund float. Env: `REFUND_VAULT_ADDRESS`. */
  refundVault?: string;
  /**
   * Exact-refund: the public URL of this seller's refund-claim endpoint (`refundClaimHandler`), sent in the 402
   * terms so a buyer's agent can claim a DENY refund. Env: `SELLER_REFUND_URL`.
   */
  refundUrl?: string;
  /** x402 facilitator that verifies and settles payments. Env: `FACILITATOR_URL`. */
  facilitatorUrl?: string;
  /** Sent as `Authorization: Bearer …` to the facilitator. Env: `FACILITATOR_API_KEY`. */
  facilitatorApiKey?: string;
  /** How long a signed payment stays valid. Default 120. */
  maxTimeoutSeconds?: number;
  /**
   * Where each paid request's outcome is recorded, for the non-delivery challenge. Default: in memory,
   * shared by every route of this process. Give a durable one in production.
   */
  deliveryLedger?: DeliveryLedger;
}

export interface ResolvedSellerConfig {
  network: NetworkName;
  chainId: number;
  /** CAIP-2, e.g. `eip155:99901`. */
  caip2: string;
  sellerAddress: string;
  delivery: DigestSigner;
  verifierAddress: string;
  verifierUrl: string;
  usdc: string;
  pactContract: string;
  refundVault?: string;
  refundUrl?: string;
  facilitatorUrl: string;
  facilitatorApiKey?: string;
  maxTimeoutSeconds: number;
  deliveryLedger: DeliveryLedger;
}

/** True for a config `resolveSellerConfig` returned: it carries the delivery signer, not the raw key. */
export function isResolvedSellerConfig(value: unknown): value is ResolvedSellerConfig {
  const v = value as Partial<ResolvedSellerConfig> | undefined;
  return Boolean(v && typeof v === "object" && typeof v.caip2 === "string" && v.delivery && typeof v.delivery.signDigest === "function");
}

export class SellerConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid seller configuration:\n- ${problems.join("\n- ")}`);
    this.name = "SellerConfigError";
  }
}

/**
 * Resolves the seller's configuration from overrides and the environment. Every value that moves money
 * or signs something is required: there is no default payee, delivery key, verifier, token or contract,
 * so a misconfigured seller fails at startup instead of paying a stranger or signing with a known key.
 */
export function resolveSellerConfig(override?: Partial<SellerConfig> | ResolvedSellerConfig): ResolvedSellerConfig {
  // Already resolved (e.g. an app resolved it once to read its address, then hands it to the middleware).
  if (isResolvedSellerConfig(override)) return override;
  const env = process.env;
  const problems: string[] = [];
  const need = (value: string | undefined, name: string): string => {
    const v = value?.trim();
    if (!v) problems.push(`${name} is not set`);
    return v ?? "";
  };
  const address = (value: string | undefined, name: string, required: boolean): string | undefined => {
    const v = required ? need(value, name) : value?.trim() || undefined;
    if (v && !EvmAddress.safeParse(v).success) problems.push(`${name} is not an EVM address`);
    return v;
  };

  const network = (override?.network ?? env.AEACUS_NETWORK?.trim()) as NetworkName | undefined;
  const known = network ? NETWORKS[network] : undefined;
  if (!network) problems.push("AEACUS_NETWORK is not set");
  else if (!known) problems.push(`AEACUS_NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}`);
  const chainIdRaw = override?.chainId ?? (env.CHAIN_ID ? Number(env.CHAIN_ID) : undefined);
  if (chainIdRaw !== undefined && known && chainIdRaw !== known.chainId) problems.push(`CHAIN_ID ${chainIdRaw} does not match AEACUS_NETWORK=${network}`);
  const chainId = known?.chainId ?? 0;

  const sellerAddress = address(override?.sellerAddress ?? env.SELLER_ADDRESS, "SELLER_ADDRESS", true)!;
  const verifierAddress = address(override?.verifierAddress ?? env.VERIFIER_ADDRESS, "VERIFIER_ADDRESS", true)!;
  const usdc = address(override?.usdc ?? env.USDC_ADDRESS, "USDC_ADDRESS", true)!;
  const pactContract = address(override?.pactContract ?? env.PACT_CONTRACT_ADDRESS, "PACT_CONTRACT_ADDRESS", true)!;
  const refundVault = address(override?.refundVault ?? env.REFUND_VAULT_ADDRESS, "REFUND_VAULT_ADDRESS", false);
  const refundUrl = (override?.refundUrl ?? env.SELLER_REFUND_URL)?.trim() || undefined;
  if (refundUrl && !/^https?:\/\//.test(refundUrl)) problems.push("SELLER_REFUND_URL is not an http(s) URL");
  const verifierUrl = need(override?.verifierUrl ?? env.VERIFIER_URL, "VERIFIER_URL");
  const facilitatorUrl = need(override?.facilitatorUrl ?? env.FACILITATOR_URL, "FACILITATOR_URL");
  const deliveryKey = need(override?.deliveryKey ?? env.SELLER_DELIVERY_KEY, "SELLER_DELIVERY_KEY");

  let delivery: DigestSigner | undefined;
  if (deliveryKey) {
    try {
      delivery = digestSignerFromKey(deliveryKey);
    } catch {
      problems.push("SELLER_DELIVERY_KEY is not a 32-byte hex private key");
    }
  }
  if (delivery && sellerAddress && delivery.address.toLowerCase() === sellerAddress.toLowerCase()) {
    problems.push("SELLER_DELIVERY_KEY must not be the payout key: use a separate key that holds no funds");
  }
  for (const url of [["VERIFIER_URL", verifierUrl], ["FACILITATOR_URL", facilitatorUrl]] as const) {
    if (url[1] && !/^https?:\/\//.test(url[1])) problems.push(`${url[0]} is not an http(s) URL`);
  }
  if (problems.length) throw new SellerConfigError(problems);

  const facilitatorApiKey = override?.facilitatorApiKey ?? env.FACILITATOR_API_KEY;
  return {
    network: network!,
    chainId,
    caip2: caip2(chainId),
    sellerAddress,
    delivery: delivery!,
    verifierAddress,
    verifierUrl,
    usdc,
    pactContract,
    facilitatorUrl,
    maxTimeoutSeconds: override?.maxTimeoutSeconds ?? 120,
    deliveryLedger: override?.deliveryLedger ?? defaultDeliveryLedger,
    ...(refundVault ? { refundVault } : {}),
    ...(refundUrl ? { refundUrl } : {}),
    ...(facilitatorApiKey ? { facilitatorApiKey } : {}),
  };
}
