/**
 * HTTP API (ROADMAP V-01): `GET /health`, `GET /v1/envelopes/:sha256`, `POST /v1/verdicts`.
 * `GET /health` also carries the verdict counters that feed the ops error-rate probe (XC-03).
 * Dependencies are injected so the app is testable without a network.
 */
import { serve } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { assertChainId, NotImplementedError, PactTermsSchema, sameAddress, type PactTerms } from "@aeacus/core";
import { publicClientFor, readPactConfig } from "@aeacus/contracts-client";
import { EvidenceItemSchema, parseAnchorReference, type EnvelopeSigner } from "@witness/core";
import { checkTermsAgainstChain, rpcChainReader, type ChainReader } from "./chain-terms.ts";
import type { VerifierConfig } from "./config.ts";
import { createEvidenceLoader } from "./evidence.ts";
import { VerdictMetrics } from "./metrics.ts";
import { ProviderNeutralLLMAdapter } from "./models/llm.ts";
import { runPipeline, type PipelineInput, type PipelineResult, type RefusedInput } from "./pipeline.ts";
import { DuplicateVerdictError, MemoryVerdictStore, PostgresVerdictStore, type VerdictStore } from "./store.ts";
import type { SignedAttestation } from "./sign.ts";
import { recordVerdictOnChain, type RecordOutcome } from "./submit.ts";

export const VerdictRequestSchema = z.object({
  terms: PactTermsSchema,
  evidence: z.array(EvidenceItemSchema).min(1),
  deliveryReceipt: z.string().min(1).optional(),
  minAmount: z.string().optional(),
  milestone: z.union([z.literal("delivery"), z.string().regex(/^dispute-[1-3]$/, "at most three disputes per pact: dispute-1, dispute-2 or dispute-3")]).default("delivery"),
});

export interface AppDeps {
  /** The verifier's key; `/health` publishes its address (the pact contract's `verifier`). */
  signer: Pick<EnvelopeSigner, "address">;
  store: VerdictStore;
  /** Reported on /health so a deployment that would lose envelopes is visible. */
  storeKind?: "postgres" | "memory";
  pipeline: (input: PipelineInput) => Promise<PipelineResult | "no-verdict" | "no-delivery-receipt" | RefusedInput>;
  /**
   * Why the request's terms can't be judged (empty when they match the chain). Throws when the chain
   * can't be read. ADR-019: the verifier never signs terms it hasn't checked against the pact.
   */
  checkTerms: (terms: PactTerms, milestone: string) => Promise<string[]>;
  /**
   * Records an escrow attestation on-chain (and releases a DENY). Without it the attestation is only returned,
   * and someone else must submit it before the verdict deadline.
   */
  record?: (signed: SignedAttestation) => Promise<RecordOutcome>;
}

const SHA256 = /^[0-9a-f]{64}$/;

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const metrics = new VerdictMetrics();

  app.get("/health", (c) =>
    c.json({
      ok: true,
      verifier: deps.signer.address,
      ...(deps.storeKind ? { store: deps.storeKind } : {}),
      verdictRequests: metrics.verdictRequests,
      verdictFailures: metrics.verdictFailures,
    }),
  );

  app.get("/v1/envelopes/:sha256", async (c) => {
    const sha = c.req.param("sha256");
    if (!SHA256.test(sha)) return c.json({ error: "invalid_sha256" }, 400);
    const envelope = await deps.store.get(sha);
    return envelope ? c.json(envelope) : c.json({ error: "not_found" }, 404);
  });

  app.post("/v1/verdicts", (c) => metrics.track(() => verdict(c, deps)));

  app.onError((err, c) => {
    console.error(JSON.stringify({ level: "error", msg: err.message }));
    return c.json({ error: "internal_error" }, 500);
  });

  return app;
}

/** One verdict request: validate, refuse a second verdict for the same milestone, run the pipeline, store the envelope. */
async function verdict(c: Context, deps: AppDeps): Promise<Response> {
  const body = await c.req.json().catch(() => undefined);
  const parsed = VerdictRequestSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
  const request = parsed.data;

  // ADR-019: judge the pact on the chain, never terms a caller chose. Fail closed if it can't be read.
  let problems: string[];
  try {
    problems = await deps.checkTerms(request.terms, request.milestone);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "terms check failed", error: (e as Error).message }));
    return c.json({ error: "chain_unavailable" }, 503);
  }
  if (problems.length) return c.json({ error: "terms_mismatch", problems }, 422);

  const existing = await deps.store.find(request.terms.pactId, request.milestone);
  if (existing) return c.json({ error: "verdict_exists", envelopeSha256: existing }, 409);

  let result: PipelineResult | "no-verdict" | "no-delivery-receipt" | RefusedInput;
  try {
    result = await deps.pipeline({
      terms: request.terms,
      evidence: request.evidence,
      milestone: request.milestone as PipelineInput["milestone"],
      ...(request.deliveryReceipt ? { deliveryReceipt: request.deliveryReceipt } : {}),
      ...(request.minAmount ? { minAmount: request.minAmount } : {}),
    });
  } catch (e) {
    if (e instanceof NotImplementedError) return c.json({ error: "not_implemented", roadmapTask: e.task }, 501);
    throw e;
  }
  if (result === "no-verdict") return c.json({ verdict: null, reason: "model_refusal" }, 202);
  if (typeof result === "object" && "refused" in result) return c.json({ error: "invalid_evidence", problems: [result.refused] }, 400);
  // ADR-020: no receipt and no answer from the pact's own seller; the silence policy decides.
  if (result === "no-delivery-receipt") return c.json({ verdict: null, reason: "no_delivery_receipt" }, 202);

  const onChain = async () => (result.attestation && deps.record ? { onChain: await deps.record(result.attestation) } : {});

  if (result.receiptOnly || !result.envelope) {
    return c.json(
      { receiptOnly: true, amount: result.amount.toString(), envelope: null, envelopeRef: null, attestation: result.attestation ?? null, ...(await onChain()) },
      200,
    );
  }

  if (!result.envelopeRef) throw new Error("pipeline returned no envelope reference");
  const ref = parseAnchorReference(result.envelopeRef);
  if (!ref) throw new Error("pipeline returned a malformed envelope reference");
  try {
    await deps.store.put(result.envelope, ref.sha256);
  } catch (e) {
    if (e instanceof DuplicateVerdictError) return c.json({ error: "verdict_exists", envelopeSha256: e.existing }, 409);
    throw e;
  }
  return c.json(
    { envelope: result.envelope, envelopeRef: result.envelopeRef, amount: result.amount.toString(), attestation: result.attestation ?? null, ...(await onChain()) },
    201,
  );
}

/**
 * Starts the verifier as a long-running server (Docker, local). Hosts that run it as a function
 * (Vercel) use `buildVerifierApp` directly; see `vercel.ts`.
 */
export async function startServer(config: VerifierConfig): Promise<ReturnType<typeof serve>> {
  const app = await buildVerifierApp(config);
  return serve({ fetch: app.fetch, port: config.port });
}

/**
 * Builds the verifier with the real pipeline: the configured model, evidence fetched from the
 * evidence bucket, and envelopes in Postgres (memory only when no database is configured).
 * Throws if the bucket can't be read over http(s) or the database can't be reached.
 */
export async function buildVerifierApp(config: VerifierConfig): Promise<Hono> {
  await assertVerifierDeployment(config);
  const modelAdapter = new ProviderNeutralLLMAdapter({
    provider: config.provider,
    modelId: config.model,
    apiKey: config.llmApiKey,
    ...(config.effort ? { effort: config.effort } : {}),
    ...(config.llmBaseUrl ? { baseUrl: config.llmBaseUrl } : {}),
  });
  const evidenceLoader = createEvidenceLoader(config.evidenceBucketUrl);
  const store = config.databaseUrl ? await PostgresVerdictStore.connect(config.databaseUrl) : new MemoryVerdictStore();
  const chain = rpcChainReader({
    chainId: config.chainId,
    rpcUrl: config.rpcUrl,
    pactContract: config.pactContract,
    ...(config.sellerRegistry ? { sellerRegistry: config.sellerRegistry } : {}),
    ...(config.refundVault ? { refundVault: config.refundVault } : {}),
  });
  return createApp({
    signer: config.signer,
    store,
    storeKind: config.databaseUrl ? "postgres" : "memory",
    checkTerms: (terms, milestone) => checkTermsAgainstChain(terms, milestone, chain, config.signer.address),
    record: (signed) =>
      recordVerdictOnChain(signed, {
        facilitatorUrl: config.facilitatorUrl,
        network: `eip155:${config.chainId}`,
        ...(config.facilitatorApiKey ? { apiKey: config.facilitatorApiKey } : {}),
      }),
    pipeline: async (input) =>
      runPipeline(input, {
        // Only asked when the buyer brings no receipt. The terms were checked against the chain first,
        // so this is the pact's own seller's endpoint, from its seller-registry entry (ADR-025).
        ...(input.deliveryReceipt ? {} : await challengeUrlFor(chain, input.terms.seller)),
        ...(input.milestone.startsWith("dispute-") ? await disputeWindowFor(chain, input.terms) : {}),
        signer: config.signer,
        modelAdapter,
        evidenceLoader,
        // NON_DELIVERY_TIMEOUT_SEC is seconds; the client's abort deadline is milliseconds.
        nonDeliveryTimeoutMs: config.nonDeliveryTimeoutSec * 1000,
        issuedAt: await chain.now(),
        envelopeBaseUrl: config.publicUrl,
      }),
  });
}

/**
 * Refuses to start against the wrong chain, or a pact contract whose verifier is another key: every
 * attestation this verifier signed would revert on-chain.
 */
export async function assertVerifierDeployment(config: Pick<VerifierConfig, "rpcUrl" | "chainId" | "pactContract" | "signer"> & { retired?: boolean }): Promise<void> {
  await assertChainId(config.rpcUrl, config.chainId);
  const { verifier } = await readPactConfig(publicClientFor(config.chainId, config.rpcUrl), config.pactContract);
  // A retired verifier (VERIFIER_RETIRED=true) finishes the pacts opened before a rotation: each pact snapshots
  // its verifier, and the chain-terms check still refuses any pact that does not name this key.
  if (config.retired) {
    if (sameAddress(verifier, config.signer.address)) throw new Error("VERIFIER_RETIRED is set, but this key is still the contract's verifier");
    return;
  }
  if (!sameAddress(verifier, config.signer.address)) {
    throw new Error(`the pact contract ${config.pactContract} trusts verifier ${verifier}, but VERIFIER_PRIVATE_KEY is ${config.signer.address}`);
  }
}

/**
 * When the paid pact was opened, and the refund window that applies: the shorter of the one in the terms and
 * the seller's refund-vault window, so a buyer cannot widen it by editing the terms.
 */
export async function disputeWindowFor(chain: ChainReader, terms: PactTerms): Promise<{ openedAt?: number; refundWindowSeconds?: number }> {
  const pact = await chain.getPact(terms.pactId.toLowerCase().replace(/^0x/, ""));
  if (!pact) return {};
  const vault = (await chain.sellerRefundWindow?.(terms.seller)) ?? null;
  return { openedAt: pact.openedAt, refundWindowSeconds: vault === null ? terms.refundWindowSeconds : Math.min(vault, terms.refundWindowSeconds) };
}

/** The seller's challenge endpoint, if it publishes one. A failed read is no endpoint, so no DENY. */
async function challengeUrlFor(chain: ChainReader, seller: string): Promise<{ sellerWebhookUrl?: string }> {
  try {
    const url = await chain.sellerChallengeUrl?.(seller);
    return url ? { sellerWebhookUrl: url } : {};
  } catch {
    return {};
  }
}
