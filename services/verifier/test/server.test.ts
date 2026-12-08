import { afterAll, describe, expect, it } from "vitest";
import { envelopeSignerFromKey, type VerificationEnvelope } from "@witness/core";
import { NotImplementedError } from "@aeacus/core";
import { createApp } from "../src/server.ts";
import { DuplicateVerdictError, MemoryVerdictStore, PostgresVerdictStore, type VerdictStore } from "../src/store.ts";
import { loadVerifierConfig, type VerifierConfigError } from "../src/config.ts";
import { runPipeline, type PipelineResult } from "../src/pipeline.ts";

/** Terms that match the chain; the chain check itself is tested in chain-terms.test.ts. */
const termsMatch = async (): Promise<string[]> => [];

const KEY = `0x${"07".repeat(32)}` as const;
const key = envelopeSignerFromKey(KEY);
const hex = "a".repeat(64);
const G = key.address;
const C = "0x2222222222222222222222222222222222222222";
const terms = {
  pactId: hex, mode: "escrow", chainId: 99901, pactContract: "0x5555555555555555555555555555555555555555", buyer: G, seller: C,
  resourceUrl: "https://seller.example/x", cap: "1", nonce: "1", conditionHash: hex,
  condition: { kind: "document.translation", lang: "pt", minPages: 1 }, verifier: G, metered: false, silence: "refund",
  verdictDeadline: 1_800_000_600, settleDeadline: 1_800_003_600, refundWindowSeconds: 0,
};
const evidence = [{ type: "document", uri: "s3://bucket/x", sha256: hex, mimeType: "application/pdf", uploader: G, createdAt: "2026-10-28T00:00:00.000Z" }];

function envelopeFor(milestone: string): VerificationEnvelope {
  return { agreementId: hex, milestoneId: milestone, verifier: G, verifierType: "automated_agent", criteria: [], evidence: [],
    proofHash: hex, signature: `0x${"11".repeat(65)}`, verdict: { decision: "ALLOW", reasons: ["OK"], policyVersion: "1" }, timestamp: "2026-10-28T00:00:00.000Z",
    conditionHash: hex } as unknown as VerificationEnvelope;
}

function fakePipeline(sha: string): () => Promise<PipelineResult> {
  return async () => ({ envelope: envelopeFor("delivery"), envelopeRef: `verdict-v1 sha256=${sha} uri=https://v.example/e/${sha}`, amount: 1_000_000n });
}

const post = (app: ReturnType<typeof createApp>, body: unknown) =>
  app.request("/v1/verdicts", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

interface Counters {
  verdictRequests: number;
  verdictFailures: number;
}

async function counters(app: ReturnType<typeof createApp>): Promise<Counters> {
  const res = await app.request("/health");
  const body = (await res.json()) as Counters;
  return { verdictRequests: body.verdictRequests, verdictFailures: body.verdictFailures };
}

describe("verifier HTTP API", () => {
  it("GET /health reports the signing key", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: runPipeline });
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, verifier: G, verdictRequests: 0, verdictFailures: 0 });
  });

  it("GET /health says where envelopes are kept", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), storeKind: "memory", pipeline: runPipeline });
    expect(((await (await app.request("/health")).json()) as { store: string }).store).toBe("memory");
  });

  it("POST /v1/verdicts stores the envelope, then rejects a second delivery verdict with 409", async () => {
    const store = new MemoryVerdictStore();
    const sha = "b".repeat(64);
    const app = createApp({ signer: key, checkTerms: termsMatch, store, pipeline: fakePipeline(sha) });
    const first = await post(app, { terms, evidence });
    expect(first.status).toBe(201);
    expect(((await first.json()) as { amount: string }).amount).toBe("1000000");

    const second = await post(app, { terms, evidence });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "verdict_exists", envelopeSha256: sha });

    const fetched = await app.request(`/v1/envelopes/${sha}`);
    expect(fetched.status).toBe(200);
  });

  it("a dispute milestone is a separate verdict", async () => {
    const store = new MemoryVerdictStore();
    await store.put(envelopeFor("delivery"), "c".repeat(64));
    const app = createApp({ signer: key, checkTerms: termsMatch, store, pipeline: fakePipeline("d".repeat(64)) });
    expect((await post(app, { terms, evidence, milestone: "delivery" })).status).toBe(409);
    expect(await store.find(hex, "dispute-1")).toBeUndefined();
  });

  it("returns 501 naming the roadmap task while the pipeline is a stub", async () => {
    const stubPipeline = () => { throw new NotImplementedError("V-02"); };
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: stubPipeline });
    const res = await post(app, { terms, evidence });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "not_implemented", roadmapTask: "V-02" });
  });

  it("returns 202 with no verdict when there is no delivery receipt and no seller answer (ADR-020)", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: async () => "no-delivery-receipt" });
    const res = await post(app, { terms, evidence });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ verdict: null, reason: "no_delivery_receipt" });
  });

  it("returns 202 with no verdict on a model refusal", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: async () => "no-verdict" });
    expect((await post(app, { terms, evidence })).status).toBe(202);
  });

  it.each([
    ["missing evidence", { terms }],
    ["bad milestone", { terms, evidence, milestone: "appeal" }],
    ["not JSON", "nope"],
  ])("rejects %s with 400", async (_n, body) => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: runPipeline });
    expect((await post(app, body)).status).toBe(400);
  });

  it("GET /v1/envelopes validates the hash and returns 404 when unknown", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: runPipeline });
    expect((await app.request("/v1/envelopes/xyz")).status).toBe(400);
    expect((await app.request(`/v1/envelopes/${"e".repeat(64)}`)).status).toBe(404);
  });
});

/** The numbers behind the `verifier_error_rate` probe (ROADMAP XC-03). */
describe("verdict counters on /health", () => {
  it("counts a served verdict and its idempotent retry as one request and no failure", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: fakePipeline("a".repeat(64)) });
    expect((await post(app, { terms, evidence })).status).toBe(201);
    expect((await post(app, { terms, evidence })).status).toBe(409);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 0 });
  });

  it("counts no request that never reached the pipeline", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: fakePipeline("b".repeat(64)) });
    expect((await post(app, { terms })).status).toBe(400);
    expect((await post(app, "nope")).status).toBe(400);
    expect(await counters(app)).toEqual({ verdictRequests: 0, verdictFailures: 0 });
  });

  it("counts a model refusal as a verdict the verifier answered", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: async () => "no-verdict" });
    expect((await post(app, { terms, evidence })).status).toBe(202);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 0 });
  });

  it("counts a crash in the pipeline as a failure, which is the 500 /health reported", async () => {
    const app = createApp({
      signer: key,
      checkTerms: termsMatch,
      store: new MemoryVerdictStore(),
      pipeline: async () => {
        throw new Error("model provider exploded");
      },
    });
    expect((await post(app, { terms, evidence })).status).toBe(500);
    expect((await post(app, { terms, evidence })).status).toBe(500);
    expect(await counters(app)).toEqual({ verdictRequests: 2, verdictFailures: 2 });
  });

  it("counts an unimplemented condition kind as a failure to serve", async () => {
    const app = createApp({ signer: key, checkTerms: termsMatch, store: new MemoryVerdictStore(), pipeline: () => { throw new NotImplementedError("V-02"); } });
    expect((await post(app, { terms, evidence })).status).toBe(501);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 1 });
  });

  it("counts a failed envelope write as a failure", async () => {
    const store: VerdictStore = {
      get: async () => undefined,
      find: async () => undefined,
      put: async () => {
        throw new Error("database is read-only");
      },
    };
    const app = createApp({ signer: key, checkTerms: termsMatch, store, pipeline: fakePipeline("9".repeat(64)) });
    expect((await post(app, { terms, evidence })).status).toBe(500);
    expect(await counters(app)).toEqual({ verdictRequests: 1, verdictFailures: 1 });
  });
});

function storeContract(name: string, open: () => Promise<VerdictStore>, skip = false) {
  describe.skipIf(skip)(name, () => {
    it("enforces one envelope per (pact, milestone)", async () => {
      const store = await open();
      await store.put(envelopeFor("delivery"), "1".repeat(64));
      const dup = await store.put(envelopeFor("delivery"), "2".repeat(64)).catch((e: unknown) => e);
      expect(dup).toBeInstanceOf(DuplicateVerdictError);
      expect((dup as DuplicateVerdictError).existing).toBe("1".repeat(64));
      await store.put(envelopeFor("dispute-1"), "3".repeat(64));
      expect(await store.find(hex, "dispute-1")).toBe("3".repeat(64));
      expect(await store.find(hex, "dispute-2")).toBeUndefined();
      expect((await store.get("1".repeat(64)))?.milestoneId).toBe("delivery");
      expect(await store.get("f".repeat(64))).toBeUndefined();
    });
  });
}

storeContract("MemoryVerdictStore", async () => new MemoryVerdictStore());

// Runs against a real database when TEST_DATABASE_URL is set (CI provides one).
const testDb = process.env.TEST_DATABASE_URL;
const pgStores: PostgresVerdictStore[] = [];
async function freshPg(): Promise<PostgresVerdictStore> {
  const store = await PostgresVerdictStore.connect(testDb!);
  pgStores.push(store);
  await (store as unknown as { pool: { query(q: string): Promise<unknown> } }).pool.query("TRUNCATE verifier_envelopes");
  return store;
}
afterAll(async () => {
  await Promise.all(pgStores.map((s) => s.close()));
});
storeContract("PostgresVerdictStore", freshPg, !testDb);

describe.skipIf(!testDb)("PostgresVerdictStore durability", () => {
  it("keeps envelopes across a reconnect, as after a restart", async () => {
    const first = await freshPg();
    await first.put(envelopeFor("delivery"), "4".repeat(64));
    await first.close();
    pgStores.splice(pgStores.indexOf(first), 1);
    const second = await PostgresVerdictStore.connect(testDb!);
    pgStores.push(second);
    expect(await second.find(hex, "delivery")).toBe("4".repeat(64));
    expect(await second.get("4".repeat(64))).toEqual(envelopeFor("delivery"));
  });
  it("lets exactly one of several concurrent verdicts for a pact through", async () => {
    const store = await freshPg();
    const results = await Promise.allSettled(
      ["5", "6", "7", "8"].map((d) => store.put(envelopeFor("delivery"), d.repeat(64))),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected" && r.reason instanceof DuplicateVerdictError)).toHaveLength(3);
  });
});

describe("loadVerifierConfig", () => {
  const env = {
    VERIFIER_PROVIDER: "example", VERIFIER_MODEL: "model-1", VERIFIER_PRIVATE_KEY: KEY,
    VERIFIER_LLM_API_KEY: "test-key", FACILITATOR_URL: "https://facilitator.example", EVIDENCE_BUCKET_URL: "s3://evidence",
    AEACUS_NETWORK: "elysium", ELYSIUM_RPC_URL: "https://rpc.example", VERIFIER_PUBLIC_URL: "https://verifier.example/",
    PACT_CONTRACT_ADDRESS: "0x5555555555555555555555555555555555555555",
    LLM_BASE_URL: "https://llm.example/v1", AEACUS_CONFIRM_REAL_FUNDS: "true",
  };
  it("refuses a non-OpenAI provider with no endpoint, and mainnet without confirmation", () => {
    const { LLM_BASE_URL: _u, AEACUS_CONFIRM_REAL_FUNDS: _c, ...bare } = env;
    expect(() => loadVerifierConfig(bare)).toThrow(/LLM_BASE_URL is not set/);
    expect(() => loadVerifierConfig(bare)).toThrow(/AEACUS_CONFIRM_REAL_FUNDS/);
    expect(() => loadVerifierConfig({ ...bare, VERIFIER_PROVIDER: "openai", AEACUS_CONFIRM_REAL_FUNDS: "true" })).not.toThrow();
  });
  it("loads a complete config with defaults", () => {
    const config = loadVerifierConfig(env);
    expect(config.signer.address).toBe(G);
    expect(config.chainId).toBe(99901);
    expect(config.sellerRegistry).toBeUndefined();
    expect(config.port).toBe(8787);
    expect(config.nonDeliveryTimeoutSec).toBe(300);
    expect(config.llmApiKey).toBe("test-key");
    expect(config.rpcUrl).toBe("https://rpc.example");
    expect(config.publicUrl).toBe("https://verifier.example");
    expect(config.databaseUrl).toBeUndefined();
  });
  it("takes its public URL from Vercel unless VERIFIER_PUBLIC_URL is set", () => {
    const { VERIFIER_PUBLIC_URL: _, ...rest } = env;
    expect(loadVerifierConfig({ ...rest, VERCEL_PROJECT_PRODUCTION_URL: "v.vercel.app" }).publicUrl).toBe("https://v.vercel.app");
    expect(loadVerifierConfig({ ...env, VERCEL_PROJECT_PRODUCTION_URL: "v.vercel.app" }).publicUrl).toBe("https://verifier.example");
    expect(() => loadVerifierConfig(rest)).toThrow(/VERIFIER_PUBLIC_URL is not set/);
  });
  it("needs a database in production so envelopes survive restarts", () => {
    expect(() => loadVerifierConfig({ ...env, NODE_ENV: "production" })).toThrow(/DATABASE_URL is not set/);
    expect(loadVerifierConfig({ ...env, NODE_ENV: "production", DATABASE_URL: "postgres://db/v" }).databaseUrl).toBe("postgres://db/v");
    expect(loadVerifierConfig({ ...env, DATABASE_URL: "postgres://db/a", VERIFIER_DATABASE_URL: "postgres://db/b" }).databaseUrl).toBe("postgres://db/b");
  });
  it("listens on the host's PORT unless VERIFIER_PORT is set", () => {
    expect(loadVerifierConfig({ ...env, PORT: "10000" }).port).toBe(10000);
    expect(loadVerifierConfig({ ...env, PORT: "10000", VERIFIER_PORT: "9000" }).port).toBe(9000);
  });
  it("accepts the key with or without 0x, and the testnet and local chains", () => {
    expect(loadVerifierConfig({ ...env, VERIFIER_PRIVATE_KEY: KEY.slice(2) }).signer.address).toBe(G);
    expect(loadVerifierConfig({ ...env, AEACUS_NETWORK: "elysium-testnet" }).chainId).toBe(99801);
    expect(loadVerifierConfig({ ...env, AEACUS_NETWORK: "local", CHAIN_ID: "1337" }).chainId).toBe(1337);
    expect(() => loadVerifierConfig({ ...env, CHAIN_ID: "1" })).toThrow(/does not match AEACUS_NETWORK/);
  });
  it("refuses addresses that are not EVM addresses", () => {
    expect(() => loadVerifierConfig({ ...env, PACT_CONTRACT_ADDRESS: "CDUXJJUNYFILEYHE3LITANJEKCDFERNAABOSG75OWATFVM776BCMFEV6" })).toThrow(/PACT_CONTRACT_ADDRESS is not an EVM address/);
    expect(() => loadVerifierConfig({ ...env, SELLER_REGISTRY_ADDRESS: "0x12" })).toThrow(/SELLER_REGISTRY_ADDRESS is not an EVM address/);
  });
  it("reports every problem at once", () => {
    try {
      loadVerifierConfig({ VERIFIER_PRIVATE_KEY: "SNOTVALID", VERIFIER_PORT: "-1" });
      expect.unreachable();
    } catch (e) {
      const problems = (e as VerifierConfigError).problems.join("\n");
      expect(problems).toMatch(/VERIFIER_PROVIDER is not set/);
      expect(problems).toMatch(/VERIFIER_LLM_API_KEY is not set/);
      expect(problems).toMatch(/VERIFIER_PRIVATE_KEY is not a secp256k1 private key/);
      expect(problems).toMatch(/AEACUS_NETWORK is not set/);
      expect(problems).toMatch(/PACT_CONTRACT_ADDRESS is not set/);
      expect(problems).toMatch(/VERIFIER_PORT must be a positive integer/);
    }
  });
});

describe("withoutTrailingSlashes", () => {
  it("drops every trailing slash and nothing else", async () => {
    const { withoutTrailingSlashes } = await import("../src/config.ts");
    expect(withoutTrailingSlashes("https://v.example///")).toBe("https://v.example");
    expect(withoutTrailingSlashes("https://v.example/a/")).toBe("https://v.example/a");
    expect(withoutTrailingSlashes("")).toBe("");
    expect(withoutTrailingSlashes("/".repeat(100_000))).toBe("");
  });
});
