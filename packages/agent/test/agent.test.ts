/**
 * The agent runtime against the real stack: an EVM running the Aeacus contracts, the real facilitator, and the
 * real seller middleware. Every purchase here is a Permit2 signature the facilitator submits on-chain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { buildTree, type Certificate, type NetworkConfig, type PactTerms } from "@aeacus/core";
import { PactState, readPact as readOnChain } from "@aeacus/contracts-client";
import { DiscoveryBazaar, GateManual, ReputationIdentity, WalletKeypair, type SellerListing, type Verifier } from "@aeacus/adapters";
import { clearTerminalPacts, pactHono, type PactRouteOptions, type SellerConfig } from "@aeacus/seller";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startLocalStack, type LocalStack } from "../../testing/src/stack.ts";
import { createAeacus, createAgentAccount, deriveNonce, getCertificate, topUp, type Aeacus, type AeacusConfig, type Pact } from "../src/index.ts";
const EV = [{ uri: "https://evidence.test/x", sha256: "ab".repeat(32), mimeType: "application/json" }];

let stack: LocalStack;
let net: NetworkConfig;
let seller: `0x${string}`;
let app: Hono;
const SELLER_ORIGIN = "https://seller.test";

const exact: PactRouteOptions<unknown> = { mode: "exact-refund", price: "1", asset: "USDC", condition: () => ({ kind: "http.ok" }), refundWindowSeconds: 3600 };
const escrow: PactRouteOptions<unknown> = { mode: "escrow", price: "2.5", asset: "USDC", condition: () => ({ kind: "document.translation", lang: "pt" }), refundWindowSeconds: 0 };

/** Routes the agent's requests for `https://seller.test/...` to the in-process seller app. */
const sellerFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== SELLER_ORIGIN) throw new Error(`unexpected fetch ${url}`);
  return app.request(url.pathname, init);
};

const allowVerifier: Verifier = {
  requestVerdict: vi.fn(async () => ({ verdict: "ALLOW" as const, amount: "1", envelopeRef: `verdict-v1 sha256=${"ee".repeat(32)}` })),
  verifyEnvelope: async () => true,
};

function listings(verifier: string): SellerListing[] {
  return [
    { resourceUrl: `${SELLER_ORIGIN}/translate`, seller, mode: "exact-refund", price: "1", verifier, refundWindowSeconds: 3600 },
    { resourceUrl: `${SELLER_ORIGIN}/escrow-translate`, seller, mode: "escrow", price: "2.5", verifier, refundWindowSeconds: 0 },
  ];
}

function agentFor(wallet: WalletKeypair, overrides: Partial<AeacusConfig> = {}): Aeacus {
  return createAeacus({
    network: net,
    wallet,
    verifierUrl: "https://verifier.test",
    publicClient: stack.chain.publicClient,
    fetchImpl: sellerFetch,
    adapters: {
      discovery: new DiscoveryBazaar({ listings: listings(stack.chain.verifier) }),
      reputation: new ReputationIdentity(),
      gate: new GateManual({ maxAutoApproveAmount: "10" }),
      verifier: allowVerifier,
    },
    ...overrides,
  });
}

/** A funded agent with no gas at all: it pays by signature only. */
async function gaslessAgent(usdc = "10"): Promise<WalletKeypair> {
  const wallet = new WalletKeypair();
  await stack.chain.mintUsdc(wallet.address(), usdc);
  expect(await stack.chain.publicClient.getBalance({ address: wallet.address() })).toBe(0n);
  return wallet;
}

beforeAll(async () => {
  stack = await startLocalStack();
  seller = (await stack.chain.newAccount()).account.address;
  const cfg: SellerConfig = {
    network: "local",
    sellerAddress: seller,
    deliveryKey: generatePrivateKey(),
    verifierAddress: stack.chain.verifier,
    verifierUrl: "https://verifier.test",
    usdc: stack.chain.addresses.usdc,
    pactContract: stack.chain.addresses.pactContract,
    refundVault: stack.chain.addresses.refundVault,
    facilitatorUrl: stack.facilitatorUrl,
  };
  app = new Hono();
  app.use("/translate", pactHono(exact, cfg));
  app.post("/translate", (c) => c.text("Texto traduzido"));
  app.use("/escrow-translate", pactHono(escrow, cfg));
  app.post("/escrow-translate", (c) => c.text("Documento traduzido"));
  app.post("/free", (c) => c.text("no paywall here"));
  net = {
    network: "local",
    chainId: stack.chain.chainId,
    rpcUrl: "http://127.0.0.1",
    usdc: stack.chain.addresses.usdc,
    permit2: stack.chain.addresses.permit2,
    pactContract: stack.chain.addresses.pactContract,
    receiptAnchor: stack.chain.addresses.receiptAnchor,
    refundVault: stack.chain.addresses.refundVault,
    facilitatorUrl: stack.facilitatorUrl,
  };
}, 60_000);
afterAll(async () => stack?.close());
beforeEach(() => clearTerminalPacts());

describe("find()", () => {
  it("finds and ranks listings", async () => {
    const results = await agentFor(new WalletKeypair()).find({ query: "translate" });
    expect(results).toHaveLength(2);
    expect(results[0]?.score).toBe(1.0);
    expect(results[0]?.resourceUrl).toBe(`${SELLER_ORIGIN}/translate`);
  });

  it("derives deterministic nonces from idempotency keys", () => {
    expect(deriveNonce("agent_request_123")).toBe(deriveNonce("agent_request_123"));
    expect(deriveNonce("agent_request_123")).not.toBe(deriveNonce("agent_request_124"));
    expect(deriveNonce("k") < 2n ** 64n).toBe(true);
  });
});

describe("buy()", () => {
  it("exact-refund: a gasless agent pays by signature; the seller is paid and the payment is recorded on-chain", async () => {
    const wallet = await gaslessAgent();
    const pw = agentFor(wallet);
    const [listing] = await pw.find({ query: "translate", modes: ["exact-refund"] });
    const before = await stack.chain.usdcBalance(seller);
    const pact = await pw.buy(listing!, { condition: { kind: "http.ok" }, idempotencyKey: crypto.randomUUID() });

    expect(new TextDecoder().decode(pact.body)).toBe("Texto traduzido");
    expect(pact.deliveryReceipt).toBeTruthy();
    expect(pact.paymentTx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(pact.terms).toMatchObject({ mode: "exact-refund", chainId: stack.chain.chainId, buyer: wallet.address(), seller, cap: "1", refundWindowSeconds: 3600 });
    expect((await stack.chain.usdcBalance(seller)) - before).toBe(1_000_000n);
    expect(await stack.chain.usdcBalance(wallet.address())).toBe(9_000_000n);
    expect(await stack.chain.publicClient.getBalance({ address: wallet.address() })).toBe(0n);

    const status = await pw.pact(pact.terms.pactId);
    expect(status).toMatchObject({ found: true, state: "paid", mode: "exact-refund", paidToSeller: "1" });
    if (status.found) expect(status.release.now).toBe(false);
  });

  it("escrow: the cap is locked in the pact contract with the seller's deadlines", async () => {
    const wallet = await gaslessAgent();
    const pw = agentFor(wallet);
    const [listing] = await pw.find({ query: "translate", modes: ["escrow"] });
    const pact = await pw.buy(listing!, { condition: { kind: "document.translation", lang: "pt" }, idempotencyKey: crypto.randomUUID() });

    expect(new TextDecoder().decode(pact.body)).toBe("Documento traduzido");
    expect(pact.terms.verdictDeadline).toBeGreaterThan(await stack.chain.now());
    expect(pact.terms.settleDeadline).toBeGreaterThan(pact.terms.verdictDeadline!);
    const onChain = await readOnChain(stack.chain.publicClient, stack.chain.addresses.pactContract, pact.terms.pactId);
    expect(onChain).toMatchObject({ state: PactState.Funded, cap: 2_500_000n });
    expect(await stack.chain.usdcBalance(wallet.address())).toBe(7_500_000n);

    const status = await pw.pact(pact.terms.pactId);
    expect(status).toMatchObject({ found: true, state: "funded", mode: "escrow", cap: "2.5" });
    if (status.found) expect(status.release).toMatchObject({ now: false });
  });

  it("the pact id commits to the pact contract, so another deployment refuses the 402", async () => {
    const wallet = await gaslessAgent();
    const pw = agentFor(wallet, { network: { ...net, pactContract: "0x1111111111111111111111111111111111111111" } });
    const [listing] = await pw.find({ query: "translate", modes: ["escrow"] });
    await expect(pw.buy(listing!, { condition: { kind: "document.translation", lang: "pt" }, idempotencyKey: "x" })).rejects.toThrow(/different pact contract/);
  });

  it("the same idempotency key gives the same pact; a retry after delivery is refused and charges nothing", async () => {
    const wallet = await gaslessAgent();
    const pw = agentFor(wallet);
    const [listing] = await pw.find({ query: "translate", modes: ["exact-refund"] });
    const key = crypto.randomUUID();
    const first = await pw.buy(listing!, { condition: { kind: "http.ok" }, idempotencyKey: key });
    await expect(pw.buy(listing!, { condition: { kind: "http.ok" }, idempotencyKey: key })).rejects.toThrow();
    expect(await stack.chain.usdcBalance(wallet.address())).toBe(9_000_000n);
    expect(first.terms.nonce).toBe(deriveNonce(key).toString());
  });

  it("refuses to pay for a different condition, payee or a higher price than agreed", async () => {
    const wallet = await gaslessAgent();
    const pw = agentFor(wallet);
    const [listing] = await pw.find({ query: "translate", modes: ["exact-refund"] });
    await expect(pw.buy(listing!, { condition: { kind: "other" }, idempotencyKey: "a" })).rejects.toThrow(/different condition/);
    await expect(pw.buy({ ...listing!, seller: privateKeyToAccount(generatePrivateKey()).address }, { condition: { kind: "http.ok" }, idempotencyKey: "b" })).rejects.toThrow(/different payee/);
    await expect(pw.buy({ ...listing!, price: "0.5" }, { condition: { kind: "http.ok" }, idempotencyKey: "c" })).rejects.toThrow(/more than the listing price/);
    await expect(pw.buy({ ...listing!, verifier: privateKeyToAccount(generatePrivateKey()).address }, { condition: { kind: "http.ok" }, idempotencyKey: "d" })).rejects.toThrow(/different verifier/);
    expect(await stack.chain.usdcBalance(wallet.address())).toBe(10_000_000n);
  });

  it("refuses a 402 for another chain", async () => {
    const pw = agentFor(await gaslessAgent(), { network: { ...net, chainId: 99901 } });
    const [listing] = await pw.find({ query: "translate", modes: ["exact-refund"] });
    await expect(pw.buy(listing!, { condition: { kind: "http.ok" }, idempotencyKey: "e" })).rejects.toThrow(/chain 31337/);
  });

  it("expects a 402 before paying", async () => {
    const pw = agentFor(await gaslessAgent());
    const listing = { ...listings(stack.chain.verifier)[0]!, resourceUrl: `${SELLER_ORIGIN}/free`, score: 1 };
    await expect(pw.buy(listing, { condition: { kind: "http.ok" }, idempotencyKey: "f" })).rejects.toThrow(/expected 402/);
  });

  it("stops at the gate when the budget is not approved", async () => {
    const wallet = await gaslessAgent();
    const pw = agentFor(wallet, {
      adapters: {
        discovery: new DiscoveryBazaar({ listings: listings(stack.chain.verifier) }),
        reputation: new ReputationIdentity(),
        gate: new GateManual({ maxAutoApproveAmount: "0.5" }),
        verifier: allowVerifier,
      },
    });
    const [listing] = await pw.find({ query: "translate", modes: ["exact-refund"] });
    await expect(pw.buy(listing!, { condition: { kind: "http.ok" }, idempotencyKey: "g" })).rejects.toThrow(/rejected by gate/);
  });

  it("an agent without enough USDC is refused before anything moves", async () => {
    const wallet = await gaslessAgent("0.5");
    const pw = agentFor(wallet);
    const [listing] = await pw.find({ query: "translate", modes: ["exact-refund"] });
    await expect(pw.buy(listing!, { condition: { kind: "http.ok" }, idempotencyKey: "h" })).rejects.toThrow(/HTTP 4\d\d|HTTP 5\d\d/);
    expect(await stack.chain.usdcBalance(wallet.address())).toBe(500_000n);
  });
});

describe("pact()", () => {
  it("reports an unknown pact as not found, never as funded", async () => {
    const status = await agentFor(new WalletKeypair()).pact("ab".repeat(32));
    expect(status).toMatchObject({ found: false });
  });

  it("past the settle deadline, release is open to anyone", async () => {
    const wallet = await gaslessAgent();
    const pw = agentFor(wallet);
    const [listing] = await pw.find({ query: "translate", modes: ["escrow"] });
    const pact = await pw.buy(listing!, { condition: { kind: "document.translation", lang: "pt" }, idempotencyKey: crypto.randomUUID() });
    await stack.chain.advance(pact.terms.settleDeadline! - (await stack.chain.now()) + 1);
    const status = await pw.pact(pact.terms.pactId);
    expect(status.found && status.release.now).toBe(true);
  });
});

describe("awaitPact()", () => {
  const terms: PactTerms = {
    pactId: "01".repeat(32),
    mode: "exact-refund",
    chainId: 31337,
    pactContract: "0x5555555555555555555555555555555555555555",
    buyer: "0x1111111111111111111111111111111111111111",
    seller: "0x2222222222222222222222222222222222222222",
    resourceUrl: "https://seller.test",
    cap: "1",
    nonce: "1",
    conditionHash: "02".repeat(32),
    condition: {},
    verifier: "0x3333333333333333333333333333333333333333",
    metered: false,
    refundWindowSeconds: 3600,
  };
  const sample: Pact = { terms, body: new Uint8Array([1, 2, 3]), deliveryReceipt: "r" };
  const pw = () => agentFor(new WalletKeypair());

  it("returns 'allowed' when until is 'verdict' and the verdict is ALLOW", async () => {
    expect(await pw().await(sample, { evidence: EV, until: "verdict" })).toBe("allowed");
  });

  it("polls until a terminal state is observed", async () => {
    let polls = 0;
    const state = await pw().await({ ...sample, terms: { ...terms, mode: "escrow" } }, { evidence: EV, pollIntervalMs: 5, timeoutMs: 500, pactReader: async () => (++polls < 3 ? "funded" : "settled") });
    expect(state).toBe("settled");
    expect(polls).toBe(3);
  });

  it("returns the observed state, never an invented one, when the timeout passes", async () => {
    expect(await pw().await(sample, { evidence: EV, pollIntervalMs: 10, timeoutMs: 50, pactReader: async () => "allowed" })).toBe("allowed");
  });

  it("an exact payment is terminal once recorded", async () => {
    expect(await pw().await(sample, { evidence: EV, pactReader: async () => "paid" })).toBe("paid");
  });

  it("reads the chain by default and throws for a pact the contract does not have", async () => {
    await expect(pw().await(sample, { evidence: EV, timeoutMs: 50 })).rejects.toThrow(/no pact with this id/);
  });
});

describe("getCertificate()", () => {
  const base = (over: Partial<Certificate>): Certificate => ({
    pactId: "01".repeat(32),
    transition: "settled",
    toSeller: "1",
    toBuyer: "0",
    leaf: "0a".repeat(32),
    status: "pending",
    receiptAnchor: "0x4444444444444444444444444444444444444444",
    chainId: 99901,
    txs: [],
    ...over,
  });

  it("verifies an anchored certificate's proof offline", async () => {
    const leaves = ["0a".repeat(32), "0b".repeat(32), "0c".repeat(32)];
    const tree = buildTree(leaves);
    const cert = await getCertificate({} as AeacusConfig, "01".repeat(32), { certificateData: base({ status: "anchored", proof: tree.proofs.get(leaves[0]!)!, root: tree.root }) });
    expect(cert.status).toBe("anchored");
  });

  it("rejects an anchored certificate with an invalid proof", async () => {
    const tree = buildTree(["0a".repeat(32), "0b".repeat(32)]);
    await expect(getCertificate({} as AeacusConfig, "01".repeat(32), { certificateData: base({ status: "anchored", proof: ["ff".repeat(32)], root: tree.root }) })).rejects.toThrow(
      "Certificate Merkle proof verification failed",
    );
  });

  it("needs a configured certificate service, and prefers certificateUrl over CERTIFICATE_URL", async () => {
    const saved = process.env.CERTIFICATE_URL;
    const asked: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      asked.push(String(url));
      return new Response(JSON.stringify(base({})), { status: 200 });
    };
    try {
      delete process.env.CERTIFICATE_URL;
      await expect(getCertificate({} as AeacusConfig, "01".repeat(32), { fetchImpl })).rejects.toThrow(/no certificate service/);
      process.env.CERTIFICATE_URL = "https://env.test";
      await getCertificate({ certificateUrl: "https://certs.test/" } as AeacusConfig, "01".repeat(32), { fetchImpl });
      await getCertificate({} as AeacusConfig, "01".repeat(32), { fetchImpl });
    } finally {
      if (saved === undefined) delete process.env.CERTIFICATE_URL;
      else process.env.CERTIFICATE_URL = saved;
    }
    expect(asked).toEqual([`https://certs.test/api/certificates/${"01".repeat(32)}`, `https://env.test/api/certificates/${"01".repeat(32)}`]);
  });
});

describe("createAgentAccount() & topUp()", () => {
  it("creates a key, funds it with USDC only, and it can buy straight away", async () => {
    const agent = createAgentAccount();
    expect(agent.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(privateKeyToAccount(agent.privateKey).address).toBe(agent.address);

    const funder = await stack.chain.newAccount("20");
    const hash = await topUp(agent.address, "5", { network: net, funder: funder.account, transport: stack.chain.transport });
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await stack.chain.usdcBalance(agent.address)).toBe(5_000_000n);
    expect(await stack.chain.publicClient.getBalance({ address: agent.address })).toBe(0n);

    const pw = agentFor(new WalletKeypair(agent.privateKey));
    const [listing] = await pw.find({ query: "translate", modes: ["exact-refund"] });
    await pw.buy(listing!, { condition: { kind: "http.ok" }, idempotencyKey: crypto.randomUUID() });
    expect(await stack.chain.usdcBalance(agent.address)).toBe(4_000_000n);
  });

  it("refuses a zero top-up and one the funder cannot cover", async () => {
    const funder = await stack.chain.newAccount("1");
    const opts = { network: net, funder: funder.account, transport: stack.chain.transport };
    await expect(topUp(createAgentAccount().address, "0", opts)).rejects.toThrow(/positive/);
    await expect(topUp(createAgentAccount().address, "2", opts)).rejects.toThrow();
  });
});
