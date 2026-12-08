/**
 * kit#158: `aeacus envelope`.
 *
 * The fixture is an envelope the real verifier pipeline produced for a json.schema delivery, signed with
 * Hardhat's well-known (public, valueless) account #0 key, so "the signature verifies" is tested against
 * bytes the verifier wrote and not against an envelope this file assembled.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { envelopeBytes, sha256Hex, signEnvelope, type UnsignedEnvelope, type VerificationEnvelope } from "@witness/core";
import { checkEnvelope, envelope, verifierAddress } from "../src/index.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "envelope-elysium-2026-12-07.json");
const REAL = JSON.parse(readFileSync(FIXTURE, "utf8")) as VerificationEnvelope;
const VERIFIER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const PACT = REAL.agreementId;
const otherAddress = () => privateKeyToAccount(generatePrivateKey()).address;
const URL_ = `https://verifier.example/v1/envelopes/${REAL.proofHash}`;

const names = (lines: { name: string; ok: boolean }[]) => Object.fromEntries(lines.map((l) => [l.name, l.ok]));

async function run(args: string[], over: Parameters<typeof envelope>[1] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  process.exitCode = undefined;
  await envelope(args, { log: (m) => out.push(m), error: (m) => err.push(m), ...over });
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return { out: out.join("\n"), err: err.join("\n"), code };
}

const serving = (body: string, status = 200) => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;

afterEach(() => {
  process.exitCode = undefined;
});

describe("checkEnvelope", () => {
  it("passes every check on an envelope a real verifier signed", () => {
    expect(names(checkEnvelope(REAL))).toEqual({ schema: true, "proof hash": true, signature: true });
  });

  it("reports a changed verdict as a bad signature, and nothing else", () => {
    const forged = { ...REAL, verdict: { ...REAL.verdict, decision: "DENY" } };
    expect(names(checkEnvelope(forged))).toEqual({ schema: true, "proof hash": true, signature: false });
  });

  it("reports swapped evidence as a bad proof hash and a bad signature", () => {
    const swapped = { ...REAL, evidence: REAL.evidence.map((e, i) => (i === 0 ? { ...e, sha256: "f".repeat(64) } : e)) };
    expect(names(checkEnvelope(swapped))).toEqual({ schema: true, "proof hash": false, signature: false });
  });

  it("stops at the schema for something that is not an envelope, and names the field", () => {
    const lines = checkEnvelope({ ...REAL, verifier: undefined });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ name: "schema", ok: false });
    expect(lines[0]!.detail).toContain("verifier");
  });

  it("accepts a reference by proof hash and says what that hash does not cover", () => {
    const ref = checkEnvelope(REAL, { referenceSha256: REAL.proofHash }).find((l) => l.name === "reference")!;
    expect(ref.ok).toBe(true);
    expect(ref.detail).toContain("another pact judged on the same files shares it");
  });

  it("accepts a reference by the hash of the signed envelope (ADR-018), and refuses any other", () => {
    const canonical = sha256Hex(envelopeBytes(REAL));
    expect(names(checkEnvelope(REAL, { referenceSha256: canonical })).reference).toBe(true);
    expect(names(checkEnvelope(REAL, { referenceSha256: "0".repeat(64) })).reference).toBe(false);
  });

  it("compares the verifier as an EVM address, in any letter case", () => {
    expect(names(checkEnvelope(REAL, { expectVerifier: VERIFIER }))["expected verifier"]).toBe(true);
    expect(names(checkEnvelope(REAL, { expectVerifier: VERIFIER.toLowerCase() }))["expected verifier"]).toBe(true);
    expect(names(checkEnvelope(REAL, { expectVerifier: otherAddress() }))["expected verifier"]).toBe(false);
    expect(checkEnvelope(REAL, { expectVerifier: "nope" }).at(-1)!.detail).toContain("not an EVM address");
    expect(verifierAddress(VERIFIER.toLowerCase())).toBe(VERIFIER);
    expect(verifierAddress("GBHP3LVWYNHPDOV3ZBCJBGX6K5VSRCRWUKX6IOUL636P7AWJ77SP7TDT")).toBeNull();
  });

  it("reports an envelope signed by a key other than the one it names as a bad signature", () => {
    const impostor = { ...REAL, verifier: otherAddress() };
    expect(names(checkEnvelope(impostor)).signature).toBe(false);
  });

  it("fails when the envelope is about a different pact than the one expected", () => {
    expect(names(checkEnvelope(REAL, { expectPact: PACT.toUpperCase() }))["expected pact"]).toBe(true);
    const other = checkEnvelope(REAL, { expectPact: "40".repeat(32) }).at(-1)!;
    expect(other.ok).toBe(false);
    expect(other.detail).toContain(PACT);
  });
});

describe("aeacus envelope", () => {
  it("reads a file, prints who signed and what was decided, and exits 0", async () => {
    const { out, code } = await run([FIXTURE]);
    expect(code).toBe(0);
    expect(out).toContain(`Verifier:  ${VERIFIER}`);
    expect(out).toContain("Decision:  ALLOW (OK)");
    expect(out).toContain("PASS  signature");
    expect(out).toContain("All 3 checks passed");
  });

  it("fetches a URL with the injected fetch", async () => {
    const fetchImpl = serving(JSON.stringify(REAL));
    const { code } = await run([URL_], { fetchImpl });
    expect(code).toBe(0);
    expect(vi.mocked(fetchImpl).mock.calls[0]![0]).toBe(URL_);
  });

  it("takes a reference, quoted or split by the shell, and checks its hash", async () => {
    const fetchImpl = serving(JSON.stringify(REAL));
    const quoted = await run([`verdict-v1 sha256=${REAL.proofHash} uri=${URL_}`], { fetchImpl });
    expect(quoted.code).toBe(0);
    expect(quoted.out).toContain("PASS  reference");

    const split = await run(["verdict-v1", `sha256=${REAL.proofHash}`, `uri=${URL_}`], { fetchImpl });
    expect(split.code).toBe(0);

    const wrong = await run([`verdict-v1 sha256=${"0".repeat(64)} uri=${URL_}`], { fetchImpl });
    expect(wrong.code).toBe(1);
    expect(wrong.out).toContain("FAIL  reference");
    expect(wrong.err).toContain("1 of 4 checks failed");
  });

  it("exits 1 and says not to rely on a tampered envelope", async () => {
    const forged = JSON.stringify({ ...REAL, verdict: { ...REAL.verdict, decision: "DENY" } });
    const { out, err, code } = await run(["e.json"], { existsImpl: () => true, readFileImpl: () => forged });
    expect(code).toBe(1);
    expect(out).toContain("FAIL  signature");
    expect(err).toContain("Do not rely on this envelope");
  });

  it("exits 1 when --expect-verifier or --expect-pact does not match", async () => {
    expect((await run([FIXTURE, "--expect-verifier", VERIFIER, "--expect-pact", PACT])).code).toBe(0);
    expect((await run([FIXTURE, "--expect-verifier", otherAddress()])).code).toBe(1);
    expect((await run([FIXTURE, "--expect-pact", "40".repeat(32)])).code).toBe(1);
  });

  it("says why nothing could be loaded: 404, server error, timeout, unreachable, not JSON, empty, missing file", async () => {
    expect((await run([URL_], { fetchImpl: serving("", 404) })).err).toContain("has no envelope (HTTP 404)");
    expect((await run([URL_], { fetchImpl: serving("", 503) })).err).toContain("answered HTTP 503");
    const timeout = vi.fn(async () => {
      throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    }) as unknown as typeof fetch;
    expect((await run([URL_], { fetchImpl: timeout, timeoutMs: 2000 })).err).toContain("did not answer within 2 s");
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect((await run([URL_], { fetchImpl: down })).err).toContain("Could not reach");
    expect((await run([URL_], { fetchImpl: serving("<html>") })).err).toContain("is not JSON");
    expect((await run(["e.json"], { existsImpl: () => true, readFileImpl: () => "  " })).err).toContain("is empty");
    const missing = await run(["nowhere.json"], { existsImpl: () => false });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No file at nowhere.json");
  });

  it("refuses plain http and a reference with nowhere to fetch from, without calling fetch", async () => {
    const fetchImpl = serving("{}");
    expect((await run(["http://verifier.example/x"], { fetchImpl })).err).toContain("only https");
    const urn = await run([`verdict-v1 sha256=${REAL.proofHash} uri=urn:aeacus:envelope:${REAL.proofHash}`], { fetchImpl });
    expect(urn.code).toBe(1);
    expect(urn.err).toContain("has no address to fetch from");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("exits 2 for bad usage and 0 for --help", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run([FIXTURE, "--expect-verifier"])).code).toBe(2);
    expect((await run([FIXTURE, "--nope"])).code).toBe(2);
    expect((await run(["a.json", "b.json"])).code).toBe(2);
    const help = await run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("aeacus envelope <reference");
  });

  it("verifies an envelope signed here too, so the check is not tied to one fixture", async () => {
    const key = generatePrivateKey();
    const unsigned: UnsignedEnvelope = { ...REAL, verifier: privateKeyToAccount(key).address };
    const signed = JSON.stringify(signEnvelope(unsigned, key));
    expect((await run(["e.json"], { existsImpl: () => true, readFileImpl: () => signed })).code).toBe(0);
  });
});
