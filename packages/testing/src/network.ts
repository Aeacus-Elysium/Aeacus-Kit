/**
 * `createTestNetwork()`: a whole Aeacus network in one process, for tests (ROADMAP K-28).
 *
 * Nothing in it is a model. It runs on `startLocalStack()`:
 *
 * - An EVM (Hardhat's EDR) with the compiled Aeacus contracts, a 6-decimal USDC with EIP-2612 permits, and
 *   the canonical Permit2 bytecode at its canonical address, as on Elysium.
 * - The real facilitator, which verifies and submits every payment on-chain and pays the gas. It can be told
 *   to refuse or fail the next call.
 * - The real verifier (`@aeacus/verifier`): same app, same checks of the terms against the chain, same
 *   signer, whose EIP-712 attestations the pact contract records. Model-free conditions are judged as in
 *   production; a condition that needs a model needs one passed in.
 * - Funded agents (USDC only: no gas, as on Elysium) wired to all of it, and `mount()` to serve your seller
 *   app (Hono, Express, or a fetch handler) at an https origin of your choosing.
 *
 * Requests to an origin nothing is mounted at throw, so a test never reaches the internet by accident.
 */
import { createHash } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { aeacusTermsOf, fromUnits, type NetworkConfig } from "@aeacus/core";
import { aeacusSellerRegistryAbi, readPact, type OnChainPact } from "@aeacus/contracts-client";
import { submitPactCall } from "@aeacus/contracts-client/submit";
import { createAeacus, type Aeacus, type Pact } from "@aeacus/agent";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair, type RankedListing, type VerdictOutput } from "@aeacus/adapters";
import { facilitatorFor, handleAutoSettle, resolveSellerConfig, type SellerConfig } from "@aeacus/seller";
import { checkTermsAgainstChain, createApp, MemoryVerdictStore, recordVerdictOnChain, rpcChainReader, runPipeline, type ChainReader, type ModelAdapter } from "@aeacus/verifier";
import { envelopeSignerFromKey, type EnvelopeSigner } from "@witness/core";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { startLocalStack, type LocalStack } from "./stack.ts";

export const VERIFIER_ORIGIN = "https://verifier.aeacus.test";
const EVIDENCE_ORIGIN = "https://evidence.aeacus.test";

export interface TestNetworkOptions {
  /** Reads evidence for conditions that need a model. Without one, such a condition gets no verdict. */
  model?: ModelAdapter;
}

export type FacilitatorFailure =
  /** The payment is judged invalid: the seller answers 402. */
  | { kind: "reject"; reason?: string }
  /** The facilitator refuses the seller's credentials: the seller answers 502, nothing charged. */
  | { kind: "unauthorized" }
  /** Unreachable during verify: 502, nothing charged. */
  | { kind: "verify-outage" }
  /** Unreachable during settle, after verifying: 502, charge unknown. Nothing moves here. */
  | { kind: "settle-outage" };

export interface TestSeller {
  /** Pass to `pact()` or `pactHono()` together with `facilitator`. */
  config: SellerConfig;
  /** The real facilitator, with `failNext` failures injected. */
  facilitator: FacilitatorClient;
  /** The payout address. */
  address: Hex;
  /** The payout key (it can sign settle authorizations). Treat it as a secret outside tests. */
  key: Hex;
  /** The address of the key that signs delivery receipts, published in the seller registry. */
  deliveryKey: Hex;
}

export interface TestAgent {
  agent: Aeacus;
  address: Hex;
  wallet: WalletKeypair;
}

export interface Offer {
  listing: RankedListing;
  /** The condition the seller asks for: pass it to `buy` as is. */
  condition: Record<string, unknown>;
  requirement: PaymentRequirements;
}

type Handler = (request: Request) => Promise<Response>;
/** An Express app: callable as a request listener, with `listen`. */
type ExpressLike = ((...args: never[]) => unknown) & { listen: (...args: never[]) => unknown };
/** A Hono app (anything with `fetch`), an Express app, or a plain fetch handler. */
type Mountable = { fetch: (request: Request) => Response | Promise<Response> } | ExpressLike | Handler;

export class TestNetwork {
  readonly evidence = new Map<string, Uint8Array>();
  readonly verifier: EnvelopeSigner;
  /** Reads the chain the way the verifier does. */
  readonly reader: ChainReader;

  private readonly apps = new Map<string, Handler>();
  private readonly servers: Server[] = [];
  private readonly sellerKeys = new Map<string, Hex>();
  private failures: FacilitatorFailure[] = [];

  constructor(
    readonly stack: LocalStack,
    private readonly options: TestNetworkOptions = {},
  ) {
    const chain = stack.chain;
    this.verifier = envelopeSignerFromKey(chain.verifierKey);
    this.reader = rpcChainReader({
      chainId: chain.chainId,
      rpcUrl: "http://127.0.0.1",
      pactContract: chain.addresses.pactContract,
      sellerRegistry: chain.addresses.sellerRegistry,
      refundVault: chain.addresses.refundVault,
      publicClient: chain.publicClient,
    });
    const verifierApp = createApp({
      signer: this.verifier,
      store: new MemoryVerdictStore(),
      storeKind: "memory",
      checkTerms: (terms, milestone) => checkTermsAgainstChain(terms, milestone, this.reader, this.verifier.address),
      // As in production (buildVerifierApp): the verifier records escrow verdicts and releases a DENY.
      record: (signed) => recordVerdictOnChain(signed, { facilitatorUrl: this.stack.facilitatorUrl, network: this.stack.network }),
      pipeline: async (input) => {
        const challenge = input.deliveryReceipt ? null : await this.reader.sellerChallengeUrl!(input.terms.seller);
        const pact = input.milestone.startsWith("dispute-") ? await this.reader.getPact(input.terms.pactId.replace(/^0x/, "")) : null;
        const vaultWindow = pact ? await this.reader.sellerRefundWindow!(input.terms.seller) : null;
        return runPipeline(input, {
          signer: this.verifier,
          modelAdapter: this.options.model ?? noModel,
          fetchImpl: this.fetch,
          evidenceLoader: async (item) => {
            const bytes = this.evidence.get(item.uri);
            if (!bytes) throw new Error(`no evidence at ${item.uri} in this test network`);
            return bytes;
          },
          issuedAt: await this.reader.now(),
          envelopeBaseUrl: VERIFIER_ORIGIN,
          ...(challenge ? { sellerWebhookUrl: challenge } : {}),
          ...(pact ? { openedAt: pact.openedAt, refundWindowSeconds: vaultWindow === null ? input.terms.refundWindowSeconds : Math.min(vaultWindow, input.terms.refundWindowSeconds) } : {}),
        });
      },
    });
    this.apps.set(VERIFIER_ORIGIN, async (req) => verifierApp.fetch(req));
  }

  /** The devchain: `advance(seconds)`, `now()`, `mintUsdc`, `addresses`, `publicClient`, … */
  get chain() {
    return this.stack.chain;
  }

  /** The verifier's address: what sellers name in their terms and what escrow pacts trust. */
  get verifierAddress(): Hex {
    return this.verifier.address as Hex;
  }

  /** The network config an agent or seller process needs for this chain. */
  get networkConfig(): NetworkConfig {
    const a = this.chain.addresses;
    return {
      network: "local",
      chainId: this.chain.chainId,
      rpcUrl: "http://127.0.0.1",
      usdc: a.usdc,
      permit2: a.permit2,
      pactContract: a.pactContract,
      receiptAnchor: a.receiptAnchor,
      refundVault: a.refundVault,
      sellerRegistry: a.sellerRegistry,
      facilitatorUrl: this.stack.facilitatorUrl,
    };
  }

  /** USDC balance as a decimal string. */
  async balance(address: string): Promise<string> {
    return fromUnits(await this.chain.usdcBalance(address));
  }

  /** The pact as the contract holds it, or null. */
  pact(pactId: string): Promise<OnChainPact | null> {
    return readPact(this.chain.publicClient, this.chain.addresses.pactContract, pactId);
  }

  /** Makes the next facilitator call a seller makes fail the given way (once per call to this). */
  failNext(failure: FacilitatorFailure): void {
    this.failures.push(failure);
  }

  /** Serves an app at an origin such as `https://shop.test`. */
  async mount(origin: string, app: Mountable): Promise<void> {
    const key = new URL(origin).origin;
    if (typeof (app as { fetch?: unknown }).fetch === "function") {
      const hono = app as { fetch: (r: Request) => Response | Promise<Response> };
      this.apps.set(key, async (req) => hono.fetch(req));
      return;
    }
    if (typeof app === "function" && typeof (app as unknown as { listen?: unknown }).listen === "function") {
      // An Express app: give it a real socket, and forward to it.
      const server = createServer(app as unknown as RequestListener);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      this.servers.push(server);
      const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      this.apps.set(key, async (req) => {
        const url = new URL(req.url);
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : new Uint8Array(await req.arrayBuffer());
        const headers = new Headers(req.headers);
        // Express builds absolute URLs from Host; keep the origin the test used.
        headers.set("x-forwarded-host", url.host);
        headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
        return globalThis.fetch(`${local}${url.pathname}${url.search}`, { method: req.method, headers, ...(body ? { body } : {}) });
      });
      return;
    }
    this.apps.set(key, app as Handler);
  }

  /** `fetch` for this network: routes to mounted apps and the verifier, and nowhere else. */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const origin = new URL(request.url).origin;
    const app = this.apps.get(origin);
    if (!app) throw new Error(`nothing is mounted at ${origin} in this test network; call net.mount("${origin}", app) first`);
    return app(request);
  };

  /**
   * A seller: a fresh payout account (with gas, for its own transactions), a separate delivery key it
   * publishes in the seller registry, and this network's verifier and facilitator.
   */
  async seller(options: { challengeUrl?: string; refundWindowSeconds?: number; overrides?: Partial<SellerConfig> } = {}): Promise<TestSeller> {
    const { key, account } = await this.chain.newAccount();
    const deliveryKeyHex = generatePrivateKey();
    const deliveryKey = privateKeyToAccount(deliveryKeyHex).address;
    const wallet = this.chain.walletFor(account);
    const registry = this.chain.addresses.sellerRegistry;
    const send = async (functionName: "setDeliveryKey" | "setChallengeUrl", arg: string) => {
      const hash = await wallet.writeContract({ address: registry, abi: aeacusSellerRegistryAbi, functionName, args: [arg as never] });
      await this.chain.publicClient.waitForTransactionReceipt({ hash });
    };
    await send("setDeliveryKey", deliveryKey);
    if (options.challengeUrl) await send("setChallengeUrl", options.challengeUrl);
    this.sellerKeys.set(account.address.toLowerCase(), key);

    const config: SellerConfig = {
      network: "local",
      sellerAddress: account.address,
      deliveryKey: deliveryKeyHex,
      verifierAddress: this.verifierAddress,
      verifierUrl: VERIFIER_ORIGIN,
      usdc: this.chain.addresses.usdc,
      pactContract: this.chain.addresses.pactContract,
      refundVault: this.chain.addresses.refundVault,
      facilitatorUrl: this.stack.facilitatorUrl,
      ...options.overrides,
    };
    return { config, facilitator: this.failing(facilitatorFor(resolveSellerConfig(config))), address: account.address, key, deliveryKey };
  }

  /** A funded agent wired to this network. `balance` in USDC (default 10); `maxSpend` gates each purchase. It holds no gas. */
  async agent(options: { balance?: string; maxSpend?: string } = {}): Promise<TestAgent> {
    const wallet = new WalletKeypair();
    const balance = options.balance ?? "10";
    if (balance !== "0") await this.chain.mintUsdc(wallet.address(), balance);
    const agent = createAeacus({
      network: this.networkConfig,
      wallet,
      verifierUrl: VERIFIER_ORIGIN,
      publicClient: this.chain.publicClient,
      fetchImpl: this.fetch,
      adapters: {
        discovery: new DiscoveryBazaar({ listings: [] }),
        reputation: new ReputationIdentity(),
        gate: new GateManual({ maxAutoApproveAmount: options.maxSpend ?? "100" }),
        verifier: new VerifierWitness({ verifierUrl: VERIFIER_ORIGIN, verifierAddress: this.verifierAddress, fetchImpl: this.fetch }),
      },
    });
    return { agent, address: wallet.address(), wallet };
  }

  /** Reads a paid route's 402 and returns a listing and condition to buy it with. */
  async offer(url: string, options: { method?: string } = {}): Promise<Offer> {
    const res = await this.fetch(url, { method: options.method ?? "POST" });
    if (res.status !== 402) throw new Error(`${url} answered HTTP ${res.status}, not 402: it is not a pact-protected route`);
    const required = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((n) => res.headers.get(n), await res.json().catch(() => undefined));
    const requirement = required.accepts[0];
    if (!requirement) throw new Error(`${url} offers no payment scheme`);
    const terms = aeacusTermsOf(requirement);
    return {
      requirement,
      condition: terms.condition,
      listing: {
        resourceUrl: url,
        seller: requirement.payTo,
        mode: terms.mode,
        price: fromUnits(BigInt(requirement.amount)),
        verifier: terms.verifier,
        refundWindowSeconds: terms.refundWindowSeconds,
        ...(terms.silence ? { silence: terms.silence } : {}),
        score: 1,
      },
    };
  }

  /**
   * Publishes the delivered body as evidence and asks the verifier for a verdict on it. For an escrow
   * pact's delivery, the verifier's attestation is then recorded on-chain (`recordVerdict`, through the
   * facilitator), exactly as an operator's submitter does.
   */
  async verdict(pact: Pact, options: { milestone?: "delivery" | `dispute-${number}`; mimeType?: string } = {}): Promise<VerdictOutput> {
    const evidence = this.putEvidence(pact.body);
    const verifier = new VerifierWitness({ verifierUrl: VERIFIER_ORIGIN, verifierAddress: this.verifierAddress, fetchImpl: this.fetch });
    const out = await verifier.requestVerdict({
      terms: pact.terms,
      evidence: [{ ...evidence, mimeType: options.mimeType ?? "application/octet-stream" }],
      ...(pact.deliveryReceipt ? { deliveryReceipt: pact.deliveryReceipt } : {}),
      ...(options.milestone ? { milestone: options.milestone } : {}),
    });
    if (out.onChain?.error) throw new Error(`the verifier could not record the verdict on-chain: ${out.onChain.error}`);
    return out;
  }

  /** The seller settles an allowed escrow pact (signed by its payout key, relayed by the facilitator). */
  async settle(pactId: string, amount?: string): Promise<void> {
    const p = await this.pact(pactId);
    if (!p) throw new Error(`no pact ${pactId}`);
    const key = this.sellerKeys.get(p.seller.toLowerCase());
    if (!key) throw new Error(`pact ${pactId} is not with a seller of this network`);
    const now = await this.chain.now();
    await handleAutoSettle(
      { pactId, verdict: "allow", allowedAmount: amount ?? fromUnits(p.allowedAmount) },
      { chainId: this.chain.chainId, pactContract: this.chain.addresses.pactContract, facilitator: { facilitatorUrl: this.stack.facilitatorUrl, network: this.stack.network, signer: privateKeyToAccount(key) }, now: () => now },
    );
  }

  /** `release`, which anyone may call once the contract allows it (through the facilitator). */
  async release(pactId: string): Promise<string> {
    return (await submitPactCall({ function: "release", pactId }, { facilitatorUrl: this.stack.facilitatorUrl, network: this.stack.network })).transaction;
  }

  /** Stores bytes as evidence the verifier can load; returns the item to send. */
  putEvidence(bytes: Uint8Array): { uri: string; sha256: string } {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const uri = `${EVIDENCE_ORIGIN}/${sha256}`;
    this.evidence.set(uri, bytes);
    return { uri, sha256 };
  }

  /** Closes Express sockets, the facilitator and the chain. */
  async close(): Promise<void> {
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.servers.length = 0;
    await this.stack.close();
  }

  /** Wraps the real facilitator client so `failNext` failures happen before it is called. */
  private failing(real: FacilitatorClient): FacilitatorClient {
    return {
      verify: async (payload: PaymentPayload, requirement: PaymentRequirements) => {
        const failure = this.failures[0]?.kind === "settle-outage" ? undefined : this.failures.shift();
        if (failure?.kind === "unauthorized") throw facilitatorError(401, "missing_auth_header");
        if (failure?.kind === "verify-outage") throw new Error("fetch failed: the test facilitator is down");
        if (failure?.kind === "reject") return { isValid: false, invalidReason: failure.reason ?? "rejected_by_test" };
        return real.verify(payload, requirement);
      },
      settle: async (payload: PaymentPayload, requirement: PaymentRequirements) => {
        if (this.failures[0]?.kind === "settle-outage") {
          this.failures.shift();
          throw facilitatorError(504, undefined);
        }
        return real.settle(payload, requirement);
      },
      getSupported: () => real.getSupported(),
    } as FacilitatorClient;
  }
}

/** The shape the x402 HTTP client throws for a non-2xx facilitator answer. */
function facilitatorError(statusCode: number, invalidReason: string | undefined): Error {
  return Object.assign(new Error(`facilitator answered HTTP ${statusCode}`), { statusCode, ...(invalidReason ? { invalidReason } : {}) });
}

/** Without a model, a condition that needs one is refused, which the verifier turns into "no verdict". */
const noModel: ModelAdapter = {
  name: "none",
  read: async () => "refusal",
};

/** Starts a test network: a devchain, the facilitator and the verifier. Close it with `net.close()`. */
export async function createTestNetwork(options: TestNetworkOptions = {}): Promise<TestNetwork> {
  return new TestNetwork(await startLocalStack(), options);
}
