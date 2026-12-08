/**
 * K-26: the agent's verdict client against the real verifier: its Hono app, its request schema, its
 * pipeline and its signer, with a model-free condition so no model is involved. Until this test the
 * client was checked only against a mock that answered in a shape the server never sends.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { envelopeSignerFromKey } from "@witness/core";
import { conditionHash, deliveryMessage, pactId as derivePactId, type PactTerms } from "@aeacus/core";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createApp, MemoryVerdictStore, runPipeline } from "../../../services/verifier/src/index.ts";
import { clearIssuedAttestations } from "../../../services/verifier/src/sign.ts";
import { NoVerdictError, VerdictExistsError, VerdictRequestError, VerifierWitness } from "../src/index.ts";

const D = { chainId: 99901, pactContract: "0x5555555555555555555555555555555555555555" };
const buyer = privateKeyToAccount(generatePrivateKey()).address;
const seller = envelopeSignerFromKey(generatePrivateKey());
const verifierKey = envelopeSignerFromKey(generatePrivateKey());
const body = new TextEncoder().encode("the file");
const bodySha = createHash("sha256").update(body).digest("hex");

function terms(expectedSha: string): PactTerms {
  const condition = { kind: "file.sha256", sha256: expectedSha };
  const condHash = conditionHash(condition);
  return {
    pactId: derivePactId({ ...D, buyer, seller: seller.address, nonce: 7n, conditionHash: condHash }),
    mode: "exact-refund",
    ...D,
    buyer,
    seller: seller.address,
    resourceUrl: "https://seller.test/file",
    cap: "0.5",
    nonce: "7",
    conditionHash: condHash,
    condition,
    verifier: verifierKey.address,
    deliveryKey: seller.address,
    metered: false,
    refundWindowSeconds: 86_400,
  };
}
const receipt = (t: PactTerms) => `sha256=${bodySha}; sig=${seller.signDigest(deliveryMessage(D, t.pactId, bodySha))}`;
const evidence = [{ uri: "https://bucket.test/file", sha256: bodySha, mimeType: "text/plain" }];

function verifierClient(checkTerms: () => Promise<string[]> = async () => []) {
  const app = createApp({
    signer: verifierKey,
    store: new MemoryVerdictStore(),
    checkTerms,
    pipeline: (input) => runPipeline(input, { signer: verifierKey, evidenceLoader: async () => body, envelopeBaseUrl: "https://verifier.test" }),
  });
  const fetchImpl: typeof fetch = async (input, init) => app.request(String(input).replace("https://verifier.test", ""), init as RequestInit);
  return new VerifierWitness({ verifierUrl: "https://verifier.test", verifierAddress: verifierKey.address, fetchImpl });
}

beforeEach(() => clearIssuedAttestations());

describe("VerifierWitness against the real verifier", () => {
  it("gets a signed ALLOW, in decimal USDC, with an envelope anyone can fetch", async () => {
    const t = terms(bodySha);
    const v = verifierClient();
    const out = await v.requestVerdict({ terms: t, evidence, deliveryReceipt: receipt(t) });
    expect(out).toMatchObject({ verdict: "ALLOW", amount: "0.5" });
    expect(out.envelopeRef).toMatch(/^verdict-v1 sha256=[0-9a-f]{64}/);
    const sha = /sha256=([0-9a-f]{64})/.exec(out.envelopeRef)![1]!;
    expect(await v.verifyEnvelope(sha)).toBe(true);
  });

  it("gets a signed DENY when the delivery is not the file named", async () => {
    const t = terms("ab".repeat(32));
    const out = await verifierClient().requestVerdict({ terms: t, evidence, deliveryReceipt: receipt(t) });
    expect(out).toMatchObject({ verdict: "DENY", amount: "0" });
  });

  it("files a dispute as its own milestone, and says so when that milestone is taken", async () => {
    const t = terms(bodySha);
    const v = verifierClient();
    await v.requestVerdict({ terms: t, evidence, deliveryReceipt: receipt(t) });
    const dispute = await v.requestVerdict({ terms: t, evidence, deliveryReceipt: receipt(t), milestone: "dispute-1" });
    expect(dispute.verdict).toBe("ALLOW");
    await expect(v.requestVerdict({ terms: t, evidence, deliveryReceipt: receipt(t), milestone: "dispute-1" })).rejects.toBeInstanceOf(VerdictExistsError);
  });

  it("reports 'no verdict' as such, not as a crash", async () => {
    const t = terms(bodySha);
    // No receipt and no seller endpoint: ADR-020's no verdict.
    const err = await verifierClient().requestVerdict({ terms: t, evidence }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoVerdictError);
    expect((err as NoVerdictError).reason).toBe("no_delivery_receipt");
  });

  it("passes on why the verifier refused the terms", async () => {
    const t = terms(bodySha);
    const err = await verifierClient(async () => ["cap does not match the pact on-chain"])
      .requestVerdict({ terms: t, evidence, deliveryReceipt: receipt(t) })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VerdictRequestError);
    expect(err).toMatchObject({ status: 422, code: "terms_mismatch", problems: ["cap does not match the pact on-chain"] });
  });
});
