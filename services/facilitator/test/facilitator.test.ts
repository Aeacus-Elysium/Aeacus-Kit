import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { caip2, conditionHash, signPayment, toBytes32, verdictTypedData, SCHEMES, type PaymentRequirement } from "@aeacus/core";
import { erc20Abi, MAX_UINT256, PactState, readPact, resolvePermitDomain } from "@aeacus/contracts-client";
import { createDevchain, type Devchain } from "../../../packages/testing/src/devchain.ts";
import { createFacilitatorApp, loadFacilitatorConfig, type FacilitatorConfigError, type FacilitatorConfig } from "../src/index.ts";

let chain: Devchain;
let app: ReturnType<typeof createFacilitatorApp>;
let config: FacilitatorConfig;

beforeAll(async () => {
  chain = await createDevchain();
  const relayer = privateKeyToAccount(generatePrivateKey());
  await chain.setGas(relayer.address);
  config = {
    network: "local",
    chainId: chain.chainId,
    rpcUrl: "http://127.0.0.1",
    usdc: chain.addresses.usdc,
    permit2: chain.addresses.permit2,
    pactContract: chain.addresses.pactContract,
    relayer,
    apiKeys: [],
    deadlineSlackSeconds: 120,
    submitsPerMinute: 1000,
    port: 0,
  };
  app = createFacilitatorApp({ config, transport: chain.transport });
}, 60_000);
afterAll(async () => chain?.close());

const condition = { kind: "document.translation", lang: "pt" };

function requirement(mode: "escrow" | "exact-refund", payTo: string, overrides: Record<string, unknown> = {}, amount = "2000000"): PaymentRequirement {
  return {
    scheme: SCHEMES[mode],
    network: caip2(chain.chainId),
    asset: chain.addresses.usdc,
    amount,
    payTo,
    maxTimeoutSeconds: 120,
    extra: {
      aeacus: {
        version: 1,
        mode,
        condition,
        deliveryKey: payTo,
        verifier: chain.verifier,
        verifierUrl: "https://verifier.example",
        pactContract: chain.addresses.pactContract,
        chainId: chain.chainId,
        ...(mode === "escrow" ? { silence: "refund", deadlines: { verdictSeconds: 600, settleSeconds: 3600 } } : {}),
        refundWindowSeconds: 0,
        ...overrides,
      },
    },
  };
}

async function pay(key: `0x${string}`, req: PaymentRequirement, opts: { idempotencyKey?: string; approve?: boolean } = {}) {
  const signer = privateKeyToAccount(key);
  const allowance = await chain.publicClient.readContract({ address: chain.addresses.usdc, abi: erc20Abi, functionName: "allowance", args: [signer.address, chain.addresses.permit2] });
  const needsApproval = opts.approve ?? allowance < BigInt(req.amount);
  const approval = needsApproval
    ? {
        domain: await resolvePermitDomain(chain.publicClient, chain.addresses.usdc, chain.chainId),
        tokenNonce: await chain.publicClient.readContract({ address: chain.addresses.usdc, abi: erc20Abi, functionName: "nonces", args: [signer.address] }),
        value: MAX_UINT256,
      }
    : undefined;
  const signed = await signPayment({
    signer,
    requirement: req,
    idempotencyKey: opts.idempotencyKey ?? crypto.randomUUID(),
    now: await chain.now(),
    permit2: chain.addresses.permit2,
    ...(approval ? { approval } : {}),
  });
  return { signed, body: { x402Version: 2, paymentPayload: { x402Version: 2, payload: signed.payload, accepted: req }, paymentRequirements: req } };
}

const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};

describe("GET /supported", () => {
  it("lists both schemes on the configured chain", async () => {
    const res = await app.request("/supported");
    const body = (await res.json()) as { kinds: Array<{ scheme: string; network: string }> };
    expect(body.kinds.map((k) => k.scheme).sort()).toEqual(["pact", "pact-exact"]);
    expect(body.kinds.every((k) => k.network === `eip155:${chain.chainId}`)).toBe(true);
  });
});

describe("escrow (pact scheme)", () => {
  it("verifies and settles a first payment with a gasless Permit2 approval, then refuses the replay", async () => {
    const buyer = await chain.newAccount("10");
    const seller = await chain.newAccount();
    const { signed, body } = await pay(buyer.key, requirement("escrow", seller.account.address));
    expect(signed.payload).toHaveProperty("approval");

    const verified = await post("/verify", body);
    expect(verified.json).toMatchObject({ isValid: true, payer: buyer.account.address });

    const settled = await post("/settle", body);
    expect(settled.status).toBe(200);
    expect(settled.json).toMatchObject({ success: true, payer: buyer.account.address, extensions: { aeacus: { pactId: signed.pactId } } });
    expect(await chain.usdcBalance(buyer.account.address)).toBe(8_000_000n);
    expect(await readPact(chain.publicClient, chain.addresses.pactContract, signed.pactId)).toMatchObject({ state: PactState.Funded, cap: 2_000_000n });

    const replay = await post("/settle", body);
    expect(replay.json).toMatchObject({ success: false, errorReason: "pact_already_exists" });
  });

  it("settles a later payment without an approval", async () => {
    const buyer = await chain.newAccount("10");
    const seller = await chain.newAccount();
    await post("/settle", (await pay(buyer.key, requirement("escrow", seller.account.address))).body);
    const second = await pay(buyer.key, requirement("escrow", seller.account.address));
    expect(second.signed.payload).not.toHaveProperty("approval");
    expect((await post("/settle", second.body)).json).toMatchObject({ success: true });
  });

  it("refuses payments that do not match the seller's terms", async () => {
    const buyer = await chain.newAccount("10");
    const seller = await chain.newAccount();
    const other = await chain.newAccount();
    const req = requirement("escrow", seller.account.address);
    const { body } = await pay(buyer.key, req);
    const reason = async (r: unknown) => (await post("/verify", { ...body, paymentRequirements: r, paymentPayload: { ...body.paymentPayload, accepted: r } })).json.invalidReason;

    expect(await reason({ ...req, amount: "2000001" })).toBe("amount_does_not_match");
    expect(await reason({ ...req, payTo: other.account.address })).toBe("seller_does_not_match_pay_to");
    expect(await reason(requirement("escrow", seller.account.address, { condition: { ...condition, lang: "es" } }))).toBe("condition_hash_mismatch");
    expect(await reason(requirement("escrow", seller.account.address, { silence: "pay" }))).toBe("silence_does_not_match_terms");
    expect(await reason(requirement("escrow", seller.account.address, { deadlines: { verdictSeconds: 6000, settleSeconds: 36000 } }))).toBe("verdict_deadline_does_not_match_terms");
    expect(await reason(requirement("escrow", seller.account.address, { verifier: other.account.address }))).toBe("verifier_does_not_match_contract");
    expect(await reason(requirement("escrow", seller.account.address, { pactContract: other.account.address }))).toBe("unsupported_pact_contract");
    expect(await reason({ ...req, network: "eip155:1" })).toBe("unsupported_network");
    expect(await reason({ ...req, asset: other.account.address })).toBe("unsupported_asset");
    expect(await reason({ ...req, scheme: "exact" })).toBe("unsupported_scheme");
    expect(await reason({ ...req, scheme: "pact-exact" })).toBe("scheme_does_not_match_mode");
  });

  it("refuses a payment signed by someone other than the buyer", async () => {
    const buyer = await chain.newAccount("10");
    const thief = await chain.newAccount();
    const seller = await chain.newAccount();
    const { body } = await pay(thief.key, requirement("escrow", seller.account.address), { approve: false });
    const payload = body.paymentPayload.payload as { params: { buyer: string } };
    payload.params.buyer = buyer.account.address;
    expect((await post("/verify", body)).json.invalidReason).toBe("invalid_signature");
  });

  it("refuses an underfunded buyer and an expired payment", async () => {
    const poor = await chain.newAccount("1");
    const seller = await chain.newAccount();
    expect((await post("/verify", (await pay(poor.key, requirement("escrow", seller.account.address))).body)).json.invalidReason).toBe("insufficient_funds");

    const buyer = await chain.newAccount("10");
    const { body } = await pay(buyer.key, requirement("escrow", seller.account.address));
    await chain.advance(600);
    expect((await post("/settle", body)).json.errorReason).toBe("payment_expired");
  });

  it("relays a verdict and a release through /pact/submit: a denied pact refunds the buyer", async () => {
    const buyer = await chain.newAccount("10");
    const seller = await chain.newAccount();
    const { signed, body } = await pay(buyer.key, requirement("escrow", seller.account.address));
    expect((await post("/settle", body)).json.success).toBe(true);

    const d = { chainId: chain.chainId, pactContract: chain.addresses.pactContract };
    const attestation = { pactId: signed.pactId, conditionHash: conditionHash(condition), envelopeHash: "7".repeat(64), verdict: "DENY" as const, amount: "0", issuedAt: await chain.now() };
    const signature = await privateKeyToAccount(chain.verifierKey).signTypedData(verdictTypedData(d, attestation));
    const network = caip2(chain.chainId);
    expect((await post("/pact/submit", { network, function: "recordVerdict", pactId: signed.pactId, attestation, signature })).json).toMatchObject({ success: true });
    expect((await post("/pact/submit", { network, function: "release", pactId: signed.pactId })).json).toMatchObject({ success: true });
    expect(await chain.usdcBalance(buyer.account.address)).toBe(10_000_000n);

    const again = await post("/pact/submit", { network, function: "release", pactId: signed.pactId });
    expect(again.status).toBe(400);
    expect(again.json.errorReason).toMatch(/reverted: (NotReleasable|InvalidState)/);
    expect((await post("/pact/submit", { network: "eip155:1", function: "release", pactId: signed.pactId })).json.errorReason).toBe("unsupported_network");
    expect((await post("/pact/submit", { network, function: "settle", pactId: signed.pactId })).status).toBe(400);
    void toBytes32;
  });
});

describe("exact-refund (pact-exact scheme)", () => {
  it("pays the seller directly and records the payment", async () => {
    const buyer = await chain.newAccount("5");
    const seller = await chain.newAccount();
    const { signed, body } = await pay(buyer.key, requirement("exact-refund", seller.account.address, {}, "1250000"));
    expect((await post("/settle", body)).json).toMatchObject({ success: true, extensions: { aeacus: { pactId: signed.pactId } } });
    expect(await chain.usdcBalance(seller.account.address)).toBe(1_250_000n);
    expect(await readPact(chain.publicClient, chain.addresses.pactContract, signed.pactId)).toMatchObject({ state: PactState.Paid, paidToSeller: 1_250_000n });
  });
});

describe("access control", () => {
  it("requires a bearer key when keys are configured", async () => {
    const locked = createFacilitatorApp({ config: { ...config, apiKeys: ["k1", "k2"] }, transport: chain.transport });
    const call = (auth?: string) =>
      locked.request("/verify", { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) }, body: "{}" });
    expect((await call()).status).toBe(401);
    expect((await call("Bearer nope")).status).toBe(401);
    expect((await call("Bearer k2")).status).toBe(400);
  });

  it("rate-limits /pact/submit per caller, counting only well-formed requests", async () => {
    const limited = createFacilitatorApp({ config: { ...config, submitsPerMinute: 1 }, transport: chain.transport });
    const post = (body: string, key?: string) =>
      limited.request("/pact/submit", { method: "POST", headers: { "Content-Type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body });
    const release = JSON.stringify({ network: `eip155:${config.chainId}`, function: "release", pactId: "ab".repeat(32) });
    // Garbage does not use up the budget.
    for (let i = 0; i < 5; i++) expect((await post("{}")).status).toBe(400);
    expect((await post(release)).status).not.toBe(429);
    expect((await post(release)).status).toBe(429);
    // Another caller has its own budget.
    expect((await post(release, "other")).status).not.toBe(429);
  });

  it("refuses to run open on real funds unless told to", () => {
    const env = {
      AEACUS_NETWORK: "elysium",
      AEACUS_CONFIRM_REAL_FUNDS: "true",
      ELYSIUM_RPC_URL: "https://rpc.example",
      USDC_ADDRESS: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
      PACT_CONTRACT_ADDRESS: "0x0000000000000000000000000000000000000001",
      FACILITATOR_PRIVATE_KEY: `0x${"11".repeat(32)}`,
    };
    expect(() => loadFacilitatorConfig(env)).toThrow(/FACILITATOR_API_KEYS is empty/);
    expect(loadFacilitatorConfig({ ...env, FACILITATOR_ALLOW_OPEN: "true" }).apiKeys).toEqual([]);
    expect(loadFacilitatorConfig({ ...env, FACILITATOR_API_KEYS: "k1, k2" }).apiKeys).toEqual(["k1", "k2"]);
    expect(loadFacilitatorConfig({ ...env, FACILITATOR_ALLOW_OPEN: "true", FACILITATOR_PORT: "", PORT: "5055" }).port).toBe(5055);
  });
});

describe("loadFacilitatorConfig", () => {
  it("lists every problem and never defaults the chain", () => {
    try {
      loadFacilitatorConfig({ AEACUS_NETWORK: "elysium", USDC_ADDRESS: "x", FACILITATOR_PRIVATE_KEY: "nope" });
      expect.unreachable();
    } catch (e) {
      const text = (e as FacilitatorConfigError).problems.join("\n");
      expect(text).toMatch(/AEACUS_CONFIRM_REAL_FUNDS/);
      expect(text).toMatch(/ELYSIUM_RPC_URL is not set/);
      expect(text).toMatch(/USDC_ADDRESS is not an EVM address/);
      expect(text).toMatch(/FACILITATOR_PRIVATE_KEY is not a 32-byte/);
    }
  });

  it("loads a testnet config", () => {
    const c = loadFacilitatorConfig({
      AEACUS_NETWORK: "elysium-testnet",
      ELYSIUM_RPC_URL: "https://rpc.example",
      USDC_ADDRESS: "0x1111111111111111111111111111111111111111",
      PACT_CONTRACT_ADDRESS: "0x2222222222222222222222222222222222222222",
      FACILITATOR_PRIVATE_KEY: generatePrivateKey(),
      FACILITATOR_API_KEYS: "a, b",
    });
    expect(c).toMatchObject({ chainId: 99801, apiKeys: ["a", "b"], deadlineSlackSeconds: 120, port: 4020 });
  });
});
