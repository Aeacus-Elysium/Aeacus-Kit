/**
 * Typed access to the Aeacus contracts on Elysium (or any EVM chain they are deployed on), built on viem.
 * ABIs and bytecode come from `generated.ts`, written from the compiled contracts; never edit that file.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  getAddress,
  http,
  type Account,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
} from "viem";
import {
  aeacusPactAbi,
  aeacusPactBytecode,
  aeacusReceiptAnchorAbi,
  aeacusReceiptAnchorBytecode,
  aeacusRefundVaultAbi,
  aeacusRefundVaultBytecode,
  aeacusSellerRegistryAbi,
  aeacusSellerRegistryBytecode,
} from "./generated.ts";

export * from "./generated.ts";

/** `AeacusPact.State`. */
export enum PactState {
  None = 0,
  Funded = 1,
  Allowed = 2,
  Denied = 3,
  Settled = 4,
  Released = 5,
  Paid = 6,
}

export enum Silence {
  Refund = 1,
  Pay = 2,
}

export enum Verdict {
  Allow = 1,
  Deny = 2,
}

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
export const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

/** A chain definition for viem from a chain id and RPC URL (Elysium uses HYPE for gas). */
export function defineEvmChain(chainId: number, rpcUrl: string, name = chainId === 99901 ? "Elysium" : `chain ${chainId}`): Chain {
  return {
    id: chainId,
    name,
    nativeCurrency: { name: chainId === 31337 ? "Ether" : "HYPE", symbol: chainId === 31337 ? "ETH" : "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  };
}

export function publicClientFor(chainId: number, rpcUrl: string): PublicClient {
  return createPublicClient({ chain: defineEvmChain(chainId, rpcUrl), transport: http(rpcUrl) });
}

/** The contract's `Pact`, as read. */
export interface OnChainPact {
  buyer: Hex;
  state: PactState;
  silence: number;
  openedAt: bigint;
  seller: Hex;
  verdictDeadline: bigint;
  verifier: Hex;
  settleDeadline: bigint;
  meterKey: Hex;
  cap: bigint;
  unitPrice: bigint;
  conditionHash: Hex;
  envelopeHash: Hex;
  allowedAmount: bigint;
  paidToSeller: bigint;
  returnedToBuyer: bigint;
}

/** The custom error a reverted call carries (`PactNotFound`, `InvalidState`, …), or undefined. */
export function revertErrorName(err: unknown): string | undefined {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) return revert.data?.errorName ?? revert.reason;
  }
  return undefined;
}

/** Reads one pact. `null` when the contract has none with this id; throws when the chain can't be read. */
export async function readPact(client: PublicClient, pactContract: string, pactIdHex: string): Promise<OnChainPact | null> {
  try {
    const p = await client.readContract({
      address: pactContract as Hex,
      abi: aeacusPactAbi,
      functionName: "getPact",
      args: [`0x${pactIdHex.replace(/^0x/, "")}` as Hex],
    });
    return { ...p, state: Number(p.state) as PactState, silence: Number(p.silence) };
  } catch (err) {
    if (revertErrorName(err) === "PactNotFound") return null;
    throw err;
  }
}

/** The pact contract's configuration. */
export async function readPactConfig(client: PublicClient, pactContract: string) {
  const address = pactContract as Hex;
  const [token, permit2, verifier, admin, maxPactDuration] = await Promise.all([
    client.readContract({ address, abi: aeacusPactAbi, functionName: "token" }),
    client.readContract({ address, abi: aeacusPactAbi, functionName: "permit2" }),
    client.readContract({ address, abi: aeacusPactAbi, functionName: "verifier" }),
    client.readContract({ address, abi: aeacusPactAbi, functionName: "admin" }),
    client.readContract({ address, abi: aeacusPactAbi, functionName: "maxPactDuration" }),
  ]);
  return { token, permit2, verifier, admin, maxPactDuration };
}

/** A seller's published delivery key and challenge URL; zero address / empty string when unset. */
export async function readSellerProfile(client: PublicClient, registry: string, seller: string) {
  const p = await client.readContract({
    address: registry as Hex,
    abi: aeacusSellerRegistryAbi,
    functionName: "profile",
    args: [seller as Hex],
  });
  return { deliveryKey: p.deliveryKey, challengeUrl: p.challengeUrl };
}

export interface DeployAeacusOptions {
  wallet: WalletClient<Transport, Chain, Account>;
  publicClient: PublicClient;
  admin: string;
  token: string;
  permit2: string;
  verifier: string;
  /** Upper bound on a pact's life, seconds. */
  maxPactDuration: bigint;
}

export interface AeacusDeployment {
  pactContract: Hex;
  refundVault: Hex;
  receiptAnchor: Hex;
  sellerRegistry: Hex;
  txs: Hex[];
}

async function deployOne(
  opts: DeployAeacusOptions,
  abi: readonly unknown[],
  bytecode: Hex,
  args: readonly unknown[],
): Promise<{ address: Hex; tx: Hex }> {
  const hash = await opts.wallet.deployContract({ abi, bytecode, args } as Parameters<typeof opts.wallet.deployContract>[0]);
  const receipt = await opts.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`deployment ${hash} failed`);
  return { address: getAddress(receipt.contractAddress), tx: hash };
}

/** Deploys the pact contract, refund vault, receipt anchor and seller registry. */
export async function deployAeacus(opts: DeployAeacusOptions): Promise<AeacusDeployment> {
  const pact = await deployOne(opts, aeacusPactAbi, aeacusPactBytecode, [
    opts.admin,
    opts.token,
    opts.permit2,
    opts.verifier,
    opts.maxPactDuration,
  ]);
  const vault = await deployOne(opts, aeacusRefundVaultAbi, aeacusRefundVaultBytecode, [pact.address]);
  const anchor = await deployOne(opts, aeacusReceiptAnchorAbi, aeacusReceiptAnchorBytecode, [opts.admin]);
  const registry = await deployOne(opts, aeacusSellerRegistryAbi, aeacusSellerRegistryBytecode, []);
  return {
    pactContract: pact.address,
    refundVault: vault.address,
    receiptAnchor: anchor.address,
    sellerRegistry: registry.address,
    txs: [pact.tx, vault.tx, anchor.tx, registry.tx],
  };
}

export * from "./token.ts";
