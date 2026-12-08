/**
 * Fails fast at startup: configuration complete, the RPC serves the configured chain, the pact contract is
 * deployed there, pays in the configured USDC, and trusts the verifier the seller names in its terms. With a
 * refund vault, the vault belongs to that pact contract and holds a float for this seller. With a seller
 * registry, the delivery key published there is the one this seller signs receipts with: the verifier checks
 * receipts against it, so a mismatch would turn every delivery into a DENY.
 */
import { aeacusRefundVaultAbi, aeacusSellerRegistryAbi, readPactConfig } from "@aeacus/contracts-client";
import { createPublicClient, http, isAddressEqual, type Hex, type PublicClient, type Transport } from "viem";
import { resolveSellerConfig, type ResolvedSellerConfig, type SellerConfig } from "./pact.ts";

export interface StartupCheckOptions {
  config?: Partial<SellerConfig> | ResolvedSellerConfig;
  /** The RPC to check against. Env: `ELYSIUM_RPC_URL`. */
  rpcUrl?: string;
  transport?: Transport;
  /** The `AeacusSellerRegistry` the verifier reads delivery keys from. Env: `SELLER_REGISTRY_ADDRESS`. */
  sellerRegistry?: string;
  /**
   * Exact-refund sellers: the longest `refundWindowSeconds` any route advertises. A refund vault is then required,
   * and its refund window for this seller must be at least this long, or refunds the 402 promised would revert.
   */
  exactRefundWindowSeconds?: number;
}

export async function runStartupChecks(options: StartupCheckOptions = {}): Promise<void> {
  const cfg = resolveSellerConfig(options.config);
  const rpcUrl = options.rpcUrl ?? process.env.ELYSIUM_RPC_URL;
  if (!options.transport && !rpcUrl) throw new Error("ELYSIUM_RPC_URL is not set");
  const client = createPublicClient({ transport: options.transport ?? http(rpcUrl) }) as PublicClient;

  const chainId = await client.getChainId();
  if (chainId !== cfg.chainId) throw new Error(`the RPC serves chain ${chainId}, but AEACUS_NETWORK=${cfg.network} is chain ${cfg.chainId}`);

  const code = await client.getCode({ address: cfg.pactContract as Hex });
  if (!code || code === "0x") throw new Error(`no contract at PACT_CONTRACT_ADDRESS ${cfg.pactContract} on chain ${chainId}`);
  const pact = await readPactConfig(client, cfg.pactContract);
  if (!isAddressEqual(pact.token, cfg.usdc as Hex)) throw new Error(`the pact contract pays in ${pact.token}, not USDC_ADDRESS ${cfg.usdc}`);
  if (!isAddressEqual(pact.verifier, cfg.verifierAddress as Hex)) {
    throw new Error(`the pact contract trusts verifier ${pact.verifier}, but VERIFIER_ADDRESS is ${cfg.verifierAddress}: escrow buyers would be refused`);
  }
  const exact = options.exactRefundWindowSeconds;
  if (exact !== undefined && !cfg.refundVault) throw new Error("exact-refund routes need REFUND_VAULT_ADDRESS: a DENY could not be refunded");
  if (cfg.refundVault) {
    const vaultPact = await client.readContract({ address: cfg.refundVault as Hex, abi: aeacusRefundVaultAbi, functionName: "pact" }).catch(() => null);
    if (!vaultPact || !isAddressEqual(vaultPact, cfg.pactContract as Hex)) throw new Error(`REFUND_VAULT_ADDRESS ${cfg.refundVault} is not a refund vault of this pact contract`);
    const [balance, , window] = await client.readContract({ address: cfg.refundVault as Hex, abi: aeacusRefundVaultAbi, functionName: "merchants", args: [cfg.sellerAddress as Hex] });
    if (exact !== undefined && window < BigInt(exact)) {
      throw new Error(`the refund vault's window for ${cfg.sellerAddress} is ${window}s, but routes promise ${exact}s: call setRefundPolicy(refunder, ${exact}) first`);
    }
    if (balance === 0n) throw new Error(`seller ${cfg.sellerAddress} has no refund float in REFUND_VAULT_ADDRESS ${cfg.refundVault}: exact-refund buyers could not be refunded (deposit first)`);
  }
  const registry = options.sellerRegistry ?? process.env.SELLER_REGISTRY_ADDRESS?.trim();
  if (registry) {
    const published = await client.readContract({ address: registry as Hex, abi: aeacusSellerRegistryAbi, functionName: "deliveryKeyOf", args: [cfg.sellerAddress as Hex] });
    if (!isAddressEqual(published, cfg.delivery.address)) {
      throw new Error(`the seller registry publishes delivery key ${published} for ${cfg.sellerAddress}, but SELLER_DELIVERY_KEY is ${cfg.delivery.address}: the verifier would reject every receipt (call setDeliveryKey)`);
    }
  }
}
