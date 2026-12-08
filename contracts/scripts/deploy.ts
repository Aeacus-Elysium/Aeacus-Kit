/**
 * Deploys Aeacus to an EVM chain (Elysium mainnet, Elysium testnet or a local devnet) and checks the result.
 *
 *   pnpm build && node --env-file=.env.deploy contracts/scripts/deploy.ts [--dry-run]
 *
 * Before deploying it checks everything it can without spending: the RPC serves the chain AEACUS_NETWORK
 * names, the chain executes the Cancun opcodes the bytecode uses, Permit2 and USDC exist there and USDC has
 * 6 decimals, and the deployer can pay gas. `--dry-run` stops after those checks.
 *
 * After deploying it reads every contract back (token, Permit2, verifier, admin, the vault's pact) and
 * fails if anything differs from what was asked. The addresses are written to
 * `deployments/<network>-<chainId>.json` and printed as the environment the services need.
 *
 * Environment:
 *   AEACUS_NETWORK            elysium | elysium-testnet | local
 *   ELYSIUM_RPC_URL           the chain's JSON-RPC
 *   DEPLOYER_PRIVATE_KEY      pays the gas; holds no role afterwards unless it is also AEACUS_ADMIN
 *   AEACUS_ADMIN              may replace the verifier and the anchorers: use a multisig on mainnet
 *   VERIFIER_ADDRESS          the key whose verdicts escrow pacts accept
 *   USDC_ADDRESS              the payment token (Elysium mainnet: 0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65)
 *   PERMIT2_ADDRESS           optional, default the canonical 0x000000000022D473030F116dDEE9F6B43aC78BA3
 *   MAX_PACT_DURATION         optional, seconds, default 2592000 (30 days)
 *   RECEIPT_ANCHORER_ADDRESS  optional: allowed to anchor receipt roots (set here only when the deployer is the admin)
 *   AEACUS_CONFIRM_REAL_FUNDS must be "true" on Elysium mainnet
 *   AEACUS_ALLOW_EOA_ADMIN    must be "true" on Elysium mainnet when AEACUS_ADMIN is not a contract
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  type Hex,
  type PublicClient,
  type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  aeacusReceiptAnchorAbi,
  aeacusRefundVaultAbi,
  defineEvmChain,
  deployAeacus,
  erc20Abi,
  readPactConfig,
  type AeacusDeployment,
} from "@aeacus/contracts-client";
import { ELYSIUM_MAINNET, NETWORKS, PERMIT2_ADDRESS, type NetworkName } from "@aeacus/core";

export interface DeployPlan {
  network: NetworkName;
  chainId: number;
  rpcUrl: string;
  deployerKey: Hex;
  admin: Hex;
  verifier: Hex;
  usdc: Hex;
  permit2: Hex;
  maxPactDuration: bigint;
  anchorer?: Hex;
}

export class DeployConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`deployment configuration problems:\n- ${problems.join("\n- ")}`);
    this.name = "DeployConfigError";
    this.problems = problems;
  }
}

/** Reads the plan from the environment, listing every problem at once. */
export function planFromEnv(env: NodeJS.ProcessEnv): DeployPlan {
  const problems: string[] = [];
  const get = (name: string) => env[name]?.trim() ?? "";
  const address = (name: string, fallback?: string): Hex => {
    const v = get(name) || fallback || "";
    if (!v) problems.push(`${name} is not set`);
    else if (!isAddress(v, { strict: false })) problems.push(`${name} is not an EVM address`);
    else if (/^0x0{40}$/i.test(v)) problems.push(`${name} is the zero address`);
    return (v && isAddress(v, { strict: false }) ? getAddress(v) : "0x") as Hex;
  };
  const network = get("AEACUS_NETWORK") as NetworkName;
  const known = NETWORKS[network];
  if (!network) problems.push("AEACUS_NETWORK is not set");
  else if (!known) problems.push(`AEACUS_NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}`);
  const rpcUrl = get("ELYSIUM_RPC_URL");
  if (!rpcUrl) problems.push("ELYSIUM_RPC_URL is not set");
  else if (!/^https?:\/\//.test(rpcUrl)) problems.push("ELYSIUM_RPC_URL is not an http(s) URL");
  const rawKey = get("DEPLOYER_PRIVATE_KEY").replace(/^0x/, "");
  if (!rawKey) problems.push("DEPLOYER_PRIVATE_KEY is not set");
  else if (!/^[0-9a-fA-F]{64}$/.test(rawKey)) problems.push("DEPLOYER_PRIVATE_KEY is not a private key (0x + 64 hex)");
  const admin = address("AEACUS_ADMIN");
  const verifier = address("VERIFIER_ADDRESS");
  const usdc = address("USDC_ADDRESS");
  const permit2 = address("PERMIT2_ADDRESS", PERMIT2_ADDRESS);
  const anchorer = get("RECEIPT_ANCHORER_ADDRESS") ? address("RECEIPT_ANCHORER_ADDRESS") : undefined;
  const durationRaw = get("MAX_PACT_DURATION") || "2592000";
  if (!/^\d+$/.test(durationRaw) || Number(durationRaw) < 3600 || Number(durationRaw) > 365 * 86400) {
    problems.push("MAX_PACT_DURATION must be a whole number of seconds between 3600 and 31536000");
  }
  if (known?.real && get("AEACUS_CONFIRM_REAL_FUNDS") !== "true") problems.push(`AEACUS_CONFIRM_REAL_FUNDS must be "true" to deploy to ${known.label}`);
  if (problems.length) throw new DeployConfigError(problems);
  const deployerKey = `0x${rawKey}` as Hex;
  if (isAddressEqual(verifier, privateKeyToAccount(deployerKey).address)) {
    throw new DeployConfigError(["VERIFIER_ADDRESS is the deployer: keep the verifier key apart from the key that deploys"]);
  }
  return {
    network,
    chainId: known!.chainId,
    rpcUrl,
    deployerKey,
    admin,
    verifier,
    usdc,
    permit2,
    maxPactDuration: BigInt(durationRaw),
    ...(anchorer ? { anchorer } : {}),
  };
}

/**
 * Init code that runs PUSH0, TSTORE and MCOPY and returns 32 bytes. An `eth_call` of it fails on a chain
 * that has not reached Cancun, where the Aeacus bytecode (OpenZeppelin 5.6 uses MCOPY) would not run.
 */
const CANCUN_PROBE = "0x60015f5d60205f5f5e60205ff3" as const;

export interface PreflightReport {
  chainId: number;
  deployer: Hex;
  deployerBalance: string;
  usdcSymbol: string;
  adminIsContract: boolean;
  warnings: string[];
}

/** Every check that costs nothing. Throws with every problem found. */
export async function preflight(plan: DeployPlan, client: PublicClient, env: NodeJS.ProcessEnv = {}): Promise<PreflightReport> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const chainId = await client.getChainId();
  if (chainId !== plan.chainId) problems.push(`the RPC serves chain ${chainId}, but AEACUS_NETWORK=${plan.network} is chain ${plan.chainId}`);
  try {
    await client.call({ data: CANCUN_PROBE });
  } catch (e) {
    problems.push(`the chain does not execute Cancun opcodes (PUSH0/TSTORE/MCOPY), which the contracts need: ${(e as Error).message.split("\n")[0]}`);
  }
  // The token and Permit2 are immutable in the contracts: on mainnet, only the canonical ones will do.
  if (plan.network === "elysium") {
    if (!isAddressEqual(plan.usdc, ELYSIUM_MAINNET.usdc)) problems.push(`USDC_ADDRESS ${plan.usdc} is not Elysium's USDC ${ELYSIUM_MAINNET.usdc}`);
    if (!isAddressEqual(plan.permit2, ELYSIUM_MAINNET.permit2)) problems.push(`PERMIT2_ADDRESS ${plan.permit2} is not the canonical Permit2 ${ELYSIUM_MAINNET.permit2}`);
  }
  const code = async (a: Hex) => (await client.getCode({ address: a }).catch(() => undefined)) ?? "0x";
  if ((await code(plan.permit2)) === "0x") problems.push(`no contract at PERMIT2_ADDRESS ${plan.permit2}`);
  let usdcSymbol = "";
  if ((await code(plan.usdc)) === "0x") problems.push(`no contract at USDC_ADDRESS ${plan.usdc}`);
  else {
    const [decimals, symbol] = await Promise.all([
      client.readContract({ address: plan.usdc, abi: erc20Abi, functionName: "decimals" }).catch(() => undefined),
      client.readContract({ address: plan.usdc, abi: erc20Abi, functionName: "symbol" }).catch(() => ""),
    ]);
    if (decimals !== 6) problems.push(`USDC_ADDRESS ${plan.usdc} has ${decimals ?? "no"} decimals; Aeacus amounts assume 6`);
    usdcSymbol = String(symbol);
    if (usdcSymbol && !/USDC/i.test(usdcSymbol)) warnings.push(`the token at USDC_ADDRESS calls itself ${usdcSymbol}`);
  }
  const deployer = privateKeyToAccount(plan.deployerKey).address;
  const balance = await client.getBalance({ address: deployer });
  if (balance === 0n) problems.push(`the deployer ${deployer} has no gas token to pay for deployment`);
  const adminIsContract = (await code(plan.admin)) !== "0x";
  if (!adminIsContract) {
    const msg = `AEACUS_ADMIN ${plan.admin} is not a contract: a single key could replace the verifier. Use a multisig.`;
    if (NETWORKS[plan.network].real && env.AEACUS_ALLOW_EOA_ADMIN !== "true") problems.push(`${msg} (set AEACUS_ALLOW_EOA_ADMIN=true to deploy anyway)`);
    else warnings.push(msg);
  }
  if (isAddressEqual(plan.admin, plan.verifier)) warnings.push("AEACUS_ADMIN is the verifier: the key that signs verdicts could also replace itself");
  if (problems.length) throw new DeployConfigError(problems);
  return { chainId, deployer, deployerBalance: formatEther(balance), usdcSymbol, adminIsContract, warnings };
}

export interface DeployResult extends AeacusDeployment {
  network: NetworkName;
  chainId: number;
  deployer: Hex;
  admin: Hex;
  verifier: Hex;
  usdc: Hex;
  permit2: Hex;
  maxPactDuration: string;
  anchorer?: Hex;
  block: string;
  deployedAt: string;
}

/** Deploys, configures the anchorer when it can, and reads everything back. */
export async function deploy(plan: DeployPlan, options: { transport?: Transport; log?: (m: string) => void } = {}): Promise<DeployResult> {
  const log = options.log ?? (() => {});
  const chain = defineEvmChain(plan.chainId, plan.rpcUrl);
  const transport = options.transport ?? http(plan.rpcUrl);
  const account = privateKeyToAccount(plan.deployerKey);
  const publicClient = createPublicClient({ chain, transport }) as PublicClient;
  const wallet = createWalletClient({ chain, transport, account });

  log("deploying AeacusPact, AeacusRefundVault, AeacusReceiptAnchor, AeacusSellerRegistry…");
  const d = await deployAeacus({ wallet, publicClient, admin: plan.admin, token: plan.usdc, permit2: plan.permit2, verifier: plan.verifier, maxPactDuration: plan.maxPactDuration });
  const txs = [...d.txs];

  if (plan.anchorer) {
    if (isAddressEqual(plan.admin, account.address)) {
      const hash = await wallet.writeContract({ address: d.receiptAnchor, abi: aeacusReceiptAnchorAbi, functionName: "setAnchorer", args: [plan.anchorer, true] });
      const r = await publicClient.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error(`setAnchorer ${hash} reverted`);
      txs.push(hash);
    } else {
      log(`the admin must call setAnchorer(${plan.anchorer}, true) on ${d.receiptAnchor}`);
    }
  }

  // Read back: what was deployed must be exactly what was asked.
  const cfg = await readPactConfig(publicClient, d.pactContract);
  const mismatches: string[] = [];
  if (!isAddressEqual(cfg.token, plan.usdc)) mismatches.push(`token ${cfg.token}`);
  if (!isAddressEqual(cfg.permit2, plan.permit2)) mismatches.push(`permit2 ${cfg.permit2}`);
  if (!isAddressEqual(cfg.verifier, plan.verifier)) mismatches.push(`verifier ${cfg.verifier}`);
  if (!isAddressEqual(cfg.admin, plan.admin)) mismatches.push(`admin ${cfg.admin}`);
  if (BigInt(cfg.maxPactDuration) !== plan.maxPactDuration) mismatches.push(`maxPactDuration ${cfg.maxPactDuration}`);
  const vaultPact = await publicClient.readContract({ address: d.refundVault, abi: aeacusRefundVaultAbi, functionName: "pact" });
  if (!isAddressEqual(vaultPact, d.pactContract)) mismatches.push(`refund vault pact ${vaultPact}`);
  const anchorAdmin = await publicClient.readContract({ address: d.receiptAnchor, abi: aeacusReceiptAnchorAbi, functionName: "admin" });
  if (!isAddressEqual(anchorAdmin, plan.admin)) mismatches.push(`receipt anchor admin ${anchorAdmin}`);
  if (mismatches.length) throw new Error(`the deployment does not match the plan: ${mismatches.join(", ")}`);

  const block = await publicClient.getBlockNumber();
  return {
    ...d,
    txs,
    network: plan.network,
    chainId: plan.chainId,
    deployer: account.address,
    admin: plan.admin,
    verifier: plan.verifier,
    usdc: plan.usdc,
    permit2: plan.permit2,
    maxPactDuration: plan.maxPactDuration.toString(),
    ...(plan.anchorer ? { anchorer: plan.anchorer } : {}),
    block: block.toString(),
    deployedAt: new Date().toISOString(),
  };
}

/** The environment the facilitator, verifier, sellers and agents need for this deployment. */
export function envFor(r: DeployResult, rpcUrl: string): string {
  return [
    `AEACUS_NETWORK=${r.network}`,
    `ELYSIUM_RPC_URL=${rpcUrl}`,
    `USDC_ADDRESS=${r.usdc}`,
    `PERMIT2_ADDRESS=${r.permit2}`,
    `PACT_CONTRACT_ADDRESS=${r.pactContract}`,
    `REFUND_VAULT_ADDRESS=${r.refundVault}`,
    `RECEIPT_ANCHOR_ADDRESS=${r.receiptAnchor}`,
    `SELLER_REGISTRY_ADDRESS=${r.sellerRegistry}`,
    `VERIFIER_ADDRESS=${r.verifier}`,
  ].join("\n");
}

export function writeDeployment(r: DeployResult, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${r.network}-${r.chainId}.json`);
  writeFileSync(file, `${JSON.stringify(r, null, 2)}\n`);
  return file;
}

async function main(argv: string[]): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  let plan: DeployPlan;
  try {
    plan = planFromEnv(process.env);
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const client = createPublicClient({ transport: http(plan.rpcUrl) }) as PublicClient;
  let report: PreflightReport;
  try {
    report = await preflight(plan, client, process.env);
  } catch (e) {
    console.error(`✗ ${(e as Error).message}`);
    return 1;
  }
  console.log(`✓ chain ${report.chainId} (${NETWORKS[plan.network].label}) runs Cancun bytecode`);
  console.log(`✓ USDC ${plan.usdc} (${report.usdcSymbol || "no symbol"}, 6 decimals); Permit2 ${plan.permit2}`);
  console.log(`✓ deployer ${report.deployer} holds ${report.deployerBalance} of the gas token`);
  console.log(`  admin ${plan.admin}${report.adminIsContract ? " (a contract)" : ""}; verifier ${plan.verifier}; max pact ${plan.maxPactDuration}s`);
  for (const w of report.warnings) console.warn(`! ${w}`);
  if (dryRun) {
    console.log("Dry run: nothing deployed.");
    return 0;
  }
  const result = await deploy(plan, { log: (m) => console.log(`  ${m}`) });
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const file = writeDeployment(result, join(root, "deployments"));
  console.log(`✓ deployed and verified; written to ${file}`);
  console.log(`\n${envFor(result, plan.rpcUrl)}`);
  return 0;
}

const entry = process.argv[1] ? resolve(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`✗ deployment failed: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
