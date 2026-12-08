/**
 * K-27: the canary's whole loop with its real dependencies (`realCanaryDeps`) on a real local chain
 * served over JSON-RPC: the real demo seller, the real `buy()`, the facilitator, the contracts, the
 * verifier, and the USDC sweep as an ERC-20 transfer. Only GitHub (the evidence store) is in memory.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "@aeacus/core";
import { NoVerdictError } from "@aeacus/adapters";
import { clearTerminalPacts } from "@aeacus/seller";
import { createTestNetwork, VERIFIER_ORIGIN, type TestNetwork, type TestSeller } from "@aeacus/testing";
import { createDemoSeller } from "../../../services/demo-seller/src/app.ts";
import { canary, canaryEnv, realCanaryDeps, reportCanary, runCanary, type CanaryEnv } from "../src/commands/canary.ts";

const SELLER_URL = "https://demo.test/fortune";
const EVIDENCE = "https://evidence.test/";
let net: TestNetwork;
let seller: TestSeller;
let rpc: { url: string; close: () => Promise<void> };

beforeAll(async () => {
  net = await createTestNetwork();
  seller = await net.seller();
  await net.mount("https://demo.test", createDemoSeller({ config: seller.config, facilitator: seller.facilitator }));
  rpc = await net.chain.serve();
}, 60_000);
afterAll(async () => {
  await rpc?.close();
  await net?.close();
});
afterEach(() => {
  process.exitCode = undefined;
  clearTerminalPacts();
});

/** A funded buyer, the env the canary reads, and a fetch that reaches the test network and a fake GitHub. */
async function world(extra: Record<string, string> = {}) {
  const buyerKey = generatePrivateKey();
  const buyer = privateKeyToAccount(buyerKey).address;
  await net.chain.mintUsdc(buyer, "1");
  const a = net.chain.addresses;
  const env: NodeJS.ProcessEnv = {
    AEACUS_NETWORK: "local",
    ELYSIUM_RPC_URL: rpc.url,
    USDC_ADDRESS: a.usdc,
    PACT_CONTRACT_ADDRESS: a.pactContract,
    FACILITATOR_URL: net.networkConfig.facilitatorUrl,
    CANARY_BUYER_KEY: buyerKey,
    CANARY_SELLER_KEY: seller.key,
    CANARY_SELLER_URL: SELLER_URL,
    VERIFIER_URL: VERIFIER_ORIGIN,
    VERIFIER_ADDRESS: net.verifierAddress,
    EVIDENCE_REPO: "acme/evidence",
    EVIDENCE_BASE_URL: EVIDENCE,
    GITHUB_TOKEN: "ghp_test",
    ...extra,
  };
  const github = new Map<string, Uint8Array>();
  const puts: { path: string; auth: string | null }[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.origin === "https://api.github.com") {
      const name = url.pathname.split("/contents/")[1]!;
      if (req.method === "PUT") {
        const body = (await req.json()) as { content: string };
        const bytes = new Uint8Array(Buffer.from(body.content, "base64"));
        github.set(name, bytes);
        net.evidence.set(`${EVIDENCE}${name}`, bytes);
        puts.push({ path: url.pathname, auth: req.headers.get("authorization") });
        return new Response("{}", { status: 201 });
      }
      return new Response("{}", { status: github.has(name) ? 200 : 404 });
    }
    if (url.href.startsWith(EVIDENCE)) {
      const bytes = github.get(url.pathname.slice(1));
      return bytes ? new Response(bytes) : new Response("", { status: 404 });
    }
    return net.fetch(req);
  };
  const cfg = canaryEnv(env);
  if (Array.isArray(cfg)) throw new Error(cfg.join("; "));
  return { cfg: cfg as CanaryEnv, env, buyer, fetchImpl, puts };
}

describe("runCanary with the real dependencies", () => {
  it("buys on-chain, verifies the receipt, publishes the bytes, gets a signed ALLOW and sweeps the seller's USDC back", async () => {
    const w = await world();
    const r = await runCanary(SELLER_URL, realCanaryDeps(w.cfg, w.fetchImpl));
    expect(r).toMatchObject({ ok: true, receiptVerified: true, verdict: "ALLOW", swept: true });
    expect(r.failedAt).toBeUndefined();
    expect(r.pactId).toMatch(/^[0-9a-f]{64}$/);
    expect(r.paymentTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.evidenceUri).toMatch(new RegExp(`^${EVIDENCE}[0-9a-f]{64}$`));
    expect(r.envelopeRef).toBeTruthy();
    expect(w.puts).toEqual([{ path: expect.stringMatching(/^\/repos\/acme\/evidence\/contents\/[0-9a-f]{64}$/), auth: "Bearer ghp_test" }]);
    // The 0.01 went to the seller and came back.
    expect(await net.balance(seller.address)).toBe("0");
    expect(await net.balance(w.buyer)).toBe("1");
  });

  it("names the step that failed and stops there", async () => {
    const w = await world();
    const deps = realCanaryDeps(w.cfg, w.fetchImpl);
    const sweep = vi.spyOn(deps, "sweep");
    const r = await runCanary(SELLER_URL, { ...deps, publishEvidence: () => Promise.reject(new Error("HTTP 403")) });
    expect(r).toMatchObject({ ok: false, failedAt: "evidence", error: "HTTP 403", receiptVerified: true });
    expect(r.verdict).toBeUndefined();
    expect(sweep).not.toHaveBeenCalled();
  });

  it("fails at verdict when the verifier signs nothing, and when it denies", async () => {
    const w = await world();
    const deps = realCanaryDeps(w.cfg, w.fetchImpl);
    const none = await runCanary(SELLER_URL, { ...deps, sweep: undefined, requestVerdict: () => Promise.reject(new NoVerdictError("model_refusal")) });
    expect(none).toMatchObject({ ok: false, failedAt: "verdict", error: "no verdict: model_refusal" });
    const deny = await runCanary(SELLER_URL, { ...deps, sweep: undefined, requestVerdict: async () => ({ verdict: "DENY", amount: "0", envelopeRef: "x" }) });
    expect(deny).toMatchObject({ ok: false, failedAt: "verdict", verdict: "DENY" });
  });

  it("fails at offer when the seller is not a pact route, and at buy when the seller uses another pact contract", async () => {
    const w = await world();
    expect(await runCanary("https://demo.test/", realCanaryDeps(w.cfg, w.fetchImpl))).toMatchObject({ ok: false, failedAt: "offer" });
    const other = await world({ PACT_CONTRACT_ADDRESS: "0x000000000000000000000000000000000000dEaD" });
    const r = await runCanary(SELLER_URL, realCanaryDeps(other.cfg, other.fetchImpl));
    expect(r).toMatchObject({ ok: false, failedAt: "buy" });
    expect(r.error).toMatch(/the canary trusts 0x000000000000000000000000000000000000dEaD/);
    expect(await net.balance(other.buyer)).toBe("1");
  });

  it("does not fail a working pact because the sweep failed", async () => {
    const w = await world();
    const r = await runCanary(SELLER_URL, { ...realCanaryDeps(w.cfg, w.fetchImpl), sweep: () => Promise.reject(new Error("insufficient funds for gas")) });
    expect(r).toMatchObject({ ok: true, swept: false, sweepError: "insufficient funds for gas" });
  });
});

describe("configuration and reporting", () => {
  it("lists every missing setting, with no hosted defaults", () => {
    const problems = canaryEnv({}) as string[];
    for (const p of ["AEACUS_NETWORK is not set", "CANARY_BUYER_KEY is not set", "CANARY_SELLER_URL is not set", "VERIFIER_URL is not set", "GITHUB_TOKEN is not set (it publishes the delivered bytes as evidence)"]) {
      expect(problems).toContain(p);
    }
    expect(problems.some((p) => p.startsWith("EVIDENCE_REPO is not set"))).toBe(true);
  });

  it("refuses a malformed key or URL", async () => {
    const w = await world();
    const problems = canaryEnv({ ...w.env, CANARY_BUYER_KEY: "SXXXX", VERIFIER_URL: "ftp://x", EVIDENCE_REPO: "nope" }) as string[];
    expect(problems).toEqual(["CANARY_BUYER_KEY is not a private key (0x + 64 hex)", "VERIFIER_URL is not an http(s) URL", "EVIDENCE_REPO must look like owner/name"]);
  });

  it("posts the result with the bearer token, and says when it could not", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response("{}", { status: 201 }));
    const result = { ok: true, sellerUrl: SELLER_URL, receiptVerified: true, startedAt: "t", durationMs: 1 };
    expect(await reportCanary(result, "https://status.test/canary", "s3cret", fetchImpl)).toBeNull();
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://status.test/canary");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer s3cret");
    expect(await reportCanary(result, "https://status.test", undefined, async () => new Response("", { status: 401 }))).toBe("the report endpoint answered HTTP 401");
  });

  it("the command prints the result, reports it, and exits non-zero on failure", async () => {
    const w = await world({ CANARY_REPORT_URL: "https://status.test/canary" });
    const reports: unknown[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) === "https://status.test/canary") {
        reports.push(JSON.parse(String(init!.body)));
        return new Response("{}", { status: 200 });
      }
      return w.fetchImpl(input, init);
    };
    const out: string[] = [];
    await canary([], { env: w.env, fetchImpl, log: (m) => out.push(m), error: () => {} });
    expect(JSON.parse(out[0]!)).toMatchObject({ ok: true });
    expect(reports).toEqual([expect.objectContaining({ ok: true, verdict: "ALLOW" })]);
    expect(process.exitCode).toBeUndefined();

    const errors: string[] = [];
    await canary([], { env: {}, log: () => {}, error: (m) => errors.push(m) });
    expect(errors[0]).toMatch(/the canary is not configured/);
    expect(process.exitCode).toBe(2);
  });
});
