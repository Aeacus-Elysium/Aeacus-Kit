/** Verifier configuration. Startup fails, listing every problem, if anything is missing. ROADMAP V-01. */
import { EvmAddress, NETWORKS, type NetworkName } from "@aeacus/core";
import { envelopeSignerFromKey, type EnvelopeSigner } from "@witness/core";

export interface VerifierConfig {
  /** LLM provider used by models/llm.ts. Recorded in every envelope. */
  provider: string;
  /** Pinned model ID. Recorded in every envelope. */
  model: string;
  /** Explicit reasoning effort, where the provider supports it. Recorded in every envelope. */
  effort?: string;
  /** API key for the model provider. Required: the verifier never invents a reading. */
  llmApiKey: string;
  /** OpenAI-compatible base URL of the provider; the adapter's default when unset. */
  llmBaseUrl?: string;
  /** Signs envelopes (Witness, EIP-191) and attestations (escrow, EIP-712). One secp256k1 key: its address is the pact contract's verifier. */
  signer: EnvelopeSigner;
  facilitatorUrl: string;
  /** Sent to the facilitator's `/pact/submit` when it requires a key. Env: `FACILITATOR_API_KEY`. */
  facilitatorApiKey?: string;
  evidenceBucketUrl: string;
  network: NetworkName;
  chainId: number;
  /** Elysium RPC: pacts are read here, and the latest block time goes into every escrow attestation. */
  rpcUrl: string;
  /** The pact contract whose pacts this verifier judges (ADR-019). */
  pactContract: string;
  /** Where sellers publish delivery keys and challenge URLs. */
  sellerRegistry?: string;
  /** The refund vault; its per-seller window bounds disputes. */
  refundVault?: string;
  /** Where this service is reachable; envelope references point at `<publicUrl>/v1/envelopes/<sha256>`. */
  publicUrl: string;
  /** Postgres for envelopes. Required in production so they survive restarts; memory otherwise. */
  databaseUrl?: string;
  /** VERIFIER_RETIRED=true: an old key after a rotation, finishing only the pacts that snapshotted it. */
  retired?: boolean;
  /** Seconds a seller has to answer a non-delivery challenge. */
  nonDeliveryTimeoutSec: number;
  port: number;
}

export class VerifierConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`invalid verifier configuration:\n- ${problems.join("\n- ")}`);
    this.problems = problems;
    this.name = "VerifierConfigError";
  }
}

function positiveInt(value: string | undefined, fallback: number, name: string, problems: string[]): number {
  if (value === undefined || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) problems.push(`${name} must be a positive integer`);
  return n;
}

function url(value: string, name: string, problems: string[]): void {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" && u.protocol !== "http:" && u.protocol !== "s3:") throw new Error();
  } catch {
    problems.push(`${name} is not a valid URL`);
  }
}

export function loadVerifierConfig(env: NodeJS.ProcessEnv): VerifierConfig {
  const problems: string[] = [];
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is not set`);
    return value ?? "";
  };

  const provider = required("VERIFIER_PROVIDER");
  const model = required("VERIFIER_MODEL");
  const effort = env.VERIFIER_EFFORT?.trim() || undefined;
  const llmApiKey = required("VERIFIER_LLM_API_KEY");
  const llmBaseUrl = env.LLM_BASE_URL?.trim() || undefined;
  if (llmBaseUrl) url(llmBaseUrl, "LLM_BASE_URL", problems);
  // The model adapter speaks the OpenAI chat-completions API, and defaults to OpenAI's endpoint. Any other provider
  // must name its (OpenAI-compatible) endpoint, or its API key would be sent to OpenAI.
  if (provider && provider.toLowerCase() !== "openai" && !llmBaseUrl) {
    problems.push(`LLM_BASE_URL is not set: VERIFIER_PROVIDER=${provider} needs its OpenAI-compatible chat-completions endpoint`);
  }
  const secret = required("VERIFIER_PRIVATE_KEY");
  const facilitatorUrl = required("FACILITATOR_URL");
  const evidenceBucketUrl = required("EVIDENCE_BUCKET_URL");
  const rpcUrl = required("ELYSIUM_RPC_URL");
  if (facilitatorUrl) url(facilitatorUrl, "FACILITATOR_URL", problems);
  if (evidenceBucketUrl) url(evidenceBucketUrl, "EVIDENCE_BUCKET_URL", problems);
  if (rpcUrl) url(rpcUrl, "ELYSIUM_RPC_URL", problems);
  const network = required("AEACUS_NETWORK");
  const known = (NETWORKS as Record<string, (typeof NETWORKS)[NetworkName]>)[network];
  if (network && !known) problems.push(`AEACUS_NETWORK must be one of ${Object.keys(NETWORKS).join(", ")}`);
  if (known?.real && env.AEACUS_CONFIRM_REAL_FUNDS !== "true") {
    problems.push(`AEACUS_CONFIRM_REAL_FUNDS must be "true" when running on ${known.label}`);
  }
  let chainId = known?.chainId ?? 0;
  const chainIdEnv = env.CHAIN_ID?.trim();
  if (chainIdEnv) {
    if (!/^\d+$/.test(chainIdEnv)) problems.push("CHAIN_ID is not a number");
    else if (known && network !== "local" && Number(chainIdEnv) !== known.chainId) problems.push(`CHAIN_ID ${chainIdEnv} does not match AEACUS_NETWORK=${network}`);
    else chainId = Number(chainIdEnv);
  }
  const address = (name: string, value: string | undefined): string | undefined => {
    if (value && !EvmAddress.safeParse(value).success) problems.push(`${name} is not an EVM address (0x + 40 hex)`);
    return value || undefined;
  };
  const pactContract = address("PACT_CONTRACT_ADDRESS", required("PACT_CONTRACT_ADDRESS")) ?? "";
  const sellerRegistry = address("SELLER_REGISTRY_ADDRESS", env.SELLER_REGISTRY_ADDRESS?.trim());
  const refundVault = address("REFUND_VAULT_ADDRESS", env.REFUND_VAULT_ADDRESS?.trim());
  // VERIFIER_PUBLIC_URL wins; otherwise Vercel's production hostname (VERCEL_PROJECT_PRODUCTION_URL,
  // no scheme).
  const vercelHost = env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const publicUrl = withoutTrailingSlashes(
    env.VERIFIER_PUBLIC_URL?.trim() ||
      (vercelHost ? `https://${vercelHost}` : "") ||
      "",
  );
  if (!publicUrl) problems.push("VERIFIER_PUBLIC_URL is not set (the URL envelope references point at)");
  else url(publicUrl, "VERIFIER_PUBLIC_URL", problems);
  const databaseUrl = env.VERIFIER_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || undefined;
  if (!databaseUrl && env.NODE_ENV === "production") {
    problems.push("DATABASE_URL is not set (production keeps envelopes in Postgres so they survive restarts)");
  }
  const nonDeliveryTimeoutSec = positiveInt(env.NON_DELIVERY_TIMEOUT_SEC, 300, "NON_DELIVERY_TIMEOUT_SEC", problems);
  // Container hosts inject PORT; VERIFIER_PORT wins when both are set.
  const portVar = env.VERIFIER_PORT?.trim() ? "VERIFIER_PORT" : "PORT";
  const port = positiveInt(env[portVar], 8787, portVar, problems);

  let signer: EnvelopeSigner | undefined;
  if (secret) {
    try {
      signer = envelopeSignerFromKey(`0x${secret.replace(/^0x/, "")}` as `0x${string}`);
    } catch {
      problems.push("VERIFIER_PRIVATE_KEY is not a secp256k1 private key (0x + 64 hex)");
    }
  }

  if (problems.length || !signer) throw new VerifierConfigError(problems);
  return {
    provider,
    model,
    ...(effort ? { effort } : {}),
    llmApiKey,
    ...(llmBaseUrl ? { llmBaseUrl } : {}),
    signer,
    facilitatorUrl,
    ...(env.FACILITATOR_API_KEY?.trim() ? { facilitatorApiKey: env.FACILITATOR_API_KEY.trim() } : {}),
    evidenceBucketUrl,
    network: network as NetworkName,
    chainId,
    rpcUrl,
    pactContract,
    ...(sellerRegistry ? { sellerRegistry } : {}),
    ...(refundVault ? { refundVault } : {}),
    publicUrl,
    ...(databaseUrl ? { databaseUrl } : {}),
    ...(env.VERIFIER_RETIRED === "true" ? { retired: true } : {}),
    nonDeliveryTimeoutSec,
    port,
  };
}

/** Drops trailing slashes. A loop rather than `/\/+$/`, which backtracks polynomially on long runs of slashes. */
export function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}
