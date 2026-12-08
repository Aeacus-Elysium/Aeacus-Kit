/**
 * `createDevchain()`: a real EVM in this process (Hardhat's EDR), with the compiled Aeacus contracts, the
 * canonical Permit2 bytecode copied from Elysium, and a 6-decimal permit-capable mock USDC deployed on it.
 * Every test that touches the chain runs the same bytecode that goes to Elysium; nothing is modelled.
 *
 * `serve()` exposes the chain over JSON-RPC on 127.0.0.1 for code that needs a URL (the CLI, examples).
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  parseEther,
  type Chain,
  type EIP1193Provider,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  type Account,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { PERMIT2_ADDRESS, toUnits } from "@aeacus/core";
import {
  aeacusPactAbi,
  aeacusReceiptAnchorAbi,
  aeacusSellerRegistryAbi,
  deployAeacus,
  mockUSDCAbi,
  mockUSDCBytecode,
  permit2RuntimeBytecode,
} from "@aeacus/contracts-client";

export const DEVCHAIN_ID = 31337;

export interface DevchainOptions {
  /** The verifier address new pacts snapshot. Default: a fresh key, exposed as `verifierKey`. */
  verifier?: Hex;
  /** Upper bound on a pact's life, seconds. Default 30 days. */
  maxPactDuration?: bigint;
  /** Unix seconds of the first block. Default: now. */
  startTime?: number;
}

export interface DevchainAddresses {
  usdc: Hex;
  permit2: Hex;
  pactContract: Hex;
  refundVault: Hex;
  receiptAnchor: Hex;
  sellerRegistry: Hex;
}

export interface Devchain {
  readonly chainId: number;
  readonly chain: Chain;
  readonly transport: Transport;
  readonly provider: EIP1193Provider;
  readonly publicClient: PublicClient;
  /** Deploys, administers the contracts and anchors receipts. */
  readonly admin: LocalAccount;
  /** The verifier key whose address the pact contract trusts (when no `verifier` was passed). */
  readonly verifierKey: Hex;
  readonly verifier: Hex;
  readonly addresses: DevchainAddresses;
  walletFor(account: Account): WalletClient<Transport, Chain, Account>;
  /** A fresh key with gas and, optionally, USDC (a decimal amount). */
  newAccount(usdc?: string): Promise<{ key: Hex; account: LocalAccount }>;
  mintUsdc(to: string, amount: string): Promise<void>;
  setGas(to: string, wei?: bigint): Promise<void>;
  usdcBalance(of: string): Promise<bigint>;
  /** The latest block's timestamp, unix seconds. */
  now(): Promise<number>;
  /** Moves the clock forward and mines a block. */
  advance(seconds: number): Promise<void>;
  /** Serves the chain at `http://127.0.0.1:<port>`. */
  /** Serves JSON-RPC on 127.0.0.1 at `port` (default: any free port). */
  serve(port?: number): Promise<{ url: string; close: () => Promise<void> }>;
  close(): Promise<void>;
}

async function startEdr(chainId: number): Promise<{ provider: EIP1193Provider; close: () => Promise<void> }> {
  // Hardhat is only needed here; loading it lazily keeps `@aeacus/testing` importable without it.
  const { createHardhatRuntimeEnvironment } = await import("hardhat/hre");
  const hre = await createHardhatRuntimeEnvironment(
    { networks: { devchain: { type: "edr-simulated", chainType: "generic", chainId, allowUnlimitedContractSize: false } } } as never,
    {},
  );
  const connection = await hre.network.connect({ network: "devchain" } as never);
  return {
    provider: connection.provider as unknown as EIP1193Provider,
    close: async () => {
      await connection.close();
    },
  };
}

export async function createDevchain(options: DevchainOptions = {}): Promise<Devchain> {
  const { provider, close } = await startEdr(DEVCHAIN_ID);
  const chain = defineChain({
    id: DEVCHAIN_ID,
    name: "Aeacus devchain",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1"] } },
  });
  const transport = custom(provider);
  const publicClient = createPublicClient({ chain, transport, pollingInterval: 50 }) as PublicClient;
  const rpc = (method: string, params: unknown[] = []) => provider.request({ method, params } as never) as Promise<unknown>;

  if (options.startTime !== undefined) {
    await rpc("evm_setNextBlockTimestamp", [`0x${options.startTime.toString(16)}`]);
    await rpc("evm_mine");
  }

  const setGas = async (to: string, wei: bigint = parseEther("1000")) => {
    await rpc("hardhat_setBalance", [getAddress(to), `0x${wei.toString(16)}`]);
  };
  const walletFor = (account: Account) => createWalletClient({ account, chain, transport }) as WalletClient<Transport, Chain, Account>;

  const admin = privateKeyToAccount(generatePrivateKey());
  await setGas(admin.address);
  const adminWallet = walletFor(admin);

  await rpc("hardhat_setCode", [PERMIT2_ADDRESS, permit2RuntimeBytecode]);

  const usdcHash = await adminWallet.deployContract({ abi: mockUSDCAbi, bytecode: mockUSDCBytecode, args: [] } as never);
  const usdcReceipt = await publicClient.waitForTransactionReceipt({ hash: usdcHash });
  const usdc = getAddress(usdcReceipt.contractAddress!);

  const verifierKey = generatePrivateKey();
  const verifier = options.verifier ?? privateKeyToAccount(verifierKey).address;
  const deployed = await deployAeacus({
    wallet: adminWallet,
    publicClient,
    admin: admin.address,
    token: usdc,
    permit2: PERMIT2_ADDRESS,
    verifier,
    maxPactDuration: options.maxPactDuration ?? 30n * 24n * 3600n,
  });
  // The receipt anchor's admin may anchor; nothing else to set up.
  void aeacusReceiptAnchorAbi;

  const addresses: DevchainAddresses = {
    usdc,
    permit2: PERMIT2_ADDRESS,
    pactContract: deployed.pactContract,
    refundVault: deployed.refundVault,
    receiptAnchor: deployed.receiptAnchor,
    sellerRegistry: deployed.sellerRegistry,
  };

  const mintUsdc = async (to: string, amount: string) => {
    const hash = await adminWallet.writeContract({ address: usdc, abi: mockUSDCAbi, functionName: "mint", args: [getAddress(to), toUnits(amount)] } as never);
    await publicClient.waitForTransactionReceipt({ hash });
  };

  const servers: Server[] = [];
  const devchain: Devchain = {
    chainId: DEVCHAIN_ID,
    chain,
    transport,
    provider,
    publicClient,
    admin,
    verifierKey,
    verifier: getAddress(verifier),
    addresses,
    walletFor,
    async newAccount(amount) {
      const key = generatePrivateKey();
      const account = privateKeyToAccount(key);
      await setGas(account.address);
      if (amount) await mintUsdc(account.address, amount);
      return { key, account };
    },
    mintUsdc,
    setGas,
    usdcBalance: (of) => publicClient.readContract({ address: usdc, abi: mockUSDCAbi, functionName: "balanceOf", args: [getAddress(of)] } as never) as Promise<bigint>,
    async now() {
      const block = await publicClient.getBlock({ blockTag: "latest" });
      return Number(block.timestamp);
    },
    async advance(seconds) {
      await rpc("evm_increaseTime", [seconds]);
      await rpc("evm_mine");
    },
    async serve(port = 0) {
      const server = createServer(async (req, res) => {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
          return;
        }
        const one = async (call: { id?: unknown; method: string; params?: unknown[] }) => {
          try {
            return { jsonrpc: "2.0", id: call.id ?? null, result: await rpc(call.method, call.params ?? []) };
          } catch (e) {
            const err = e as { code?: number; message?: string; data?: unknown };
            return { jsonrpc: "2.0", id: call.id ?? null, error: { code: err.code ?? -32603, message: err.message ?? String(e), data: err.data } };
          }
        };
        const out = Array.isArray(body) ? await Promise.all(body.map(one)) : await one(body as never);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(out, (_k, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v)));
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      servers.push(server);
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return { url, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
    },
    async close() {
      await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
      await close();
    },
  };
  void aeacusPactAbi;
  void aeacusSellerRegistryAbi;
  return devchain;
}
