import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { PERMIT2_ADDRESS } from "@aeacus/core";
import { createDevchain, type Devchain } from "../../testing/src/devchain.ts";
import { aeacusSellerRegistryAbi, readPact, readPactConfig, readSellerProfile, resolvePermitDomain, isPermit2NonceFree, ZERO_ADDRESS } from "../src/index.ts";
import { pactCallFor, sendPactCall, submitPactCall, PACT_SUBMIT_FUNCTIONS } from "../src/submit.ts";

let chain: Devchain;
beforeAll(async () => {
  chain = await createDevchain();
}, 60_000);
afterAll(async () => chain?.close());

describe("readers", () => {
  it("readPact is null for an unknown pact", async () => {
    expect(await readPact(chain.publicClient, chain.addresses.pactContract, "ab".repeat(32))).toBeNull();
  });

  it("readPactConfig reports the deployment", async () => {
    const c = await readPactConfig(chain.publicClient, chain.addresses.pactContract);
    expect(getAddress(c.token)).toBe(chain.addresses.usdc);
    expect(getAddress(c.permit2)).toBe(PERMIT2_ADDRESS);
    expect(getAddress(c.verifier)).toBe(chain.verifier);
    expect(getAddress(c.admin)).toBe(chain.admin.address);
  });

  it("readSellerProfile reads what the seller published", async () => {
    const seller = await chain.newAccount();
    expect(await readSellerProfile(chain.publicClient, chain.addresses.sellerRegistry, seller.account.address)).toEqual({ deliveryKey: ZERO_ADDRESS, challengeUrl: "" });
    const wallet = chain.walletFor(seller.account);
    const key = (await chain.newAccount()).account.address;
    await chain.publicClient.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: chain.addresses.sellerRegistry, abi: aeacusSellerRegistryAbi, functionName: "setDeliveryKey", args: [key] }) });
    await chain.publicClient.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: chain.addresses.sellerRegistry, abi: aeacusSellerRegistryAbi, functionName: "setChallengeUrl", args: ["https://seller.example/challenge"] }) });
    expect(await readSellerProfile(chain.publicClient, chain.addresses.sellerRegistry, seller.account.address)).toEqual({ deliveryKey: key, challengeUrl: "https://seller.example/challenge" });
  });

  it("resolves the token's EIP-2612 domain and reads Permit2 nonces", async () => {
    const domain = await resolvePermitDomain(chain.publicClient, chain.addresses.usdc, chain.chainId);
    expect(domain).toMatchObject({ name: "USDC", version: "1", chainId: chain.chainId });
    expect(await isPermit2NonceFree(chain.publicClient, PERMIT2_ADDRESS, chain.admin.address, 12345n)).toBe(true);
  });
});

describe("pact calls", () => {
  const id = "cd".repeat(32);

  it("maps each submit request to its contract call", () => {
    expect(PACT_SUBMIT_FUNCTIONS).toEqual(["recordVerdict", "settleBySig", "closeMeterBySig", "release"]);
    expect(pactCallFor({ function: "release", pactId: id })).toEqual({ functionName: "release", args: [`0x${id}`] });
    expect(pactCallFor({ function: "settleBySig", pactId: id, actual: "5", deadline: 9, signature: "0x01" }).args).toEqual([`0x${id}`, 5n, 9n, "0x01"]);
    const attestation = { pactId: "ef".repeat(32), conditionHash: id, envelopeHash: id, verdict: "ALLOW" as const, amount: "1", issuedAt: 1 };
    expect(() => pactCallFor({ function: "recordVerdict", pactId: id, attestation, signature: "0x01" })).toThrow(/another pact/);
    expect(() => pactCallFor({ function: "explode", pactId: id } as never)).toThrow(/unsupported/);
  });

  it("submitPactCall posts to the facilitator and surfaces its refusal", async () => {
    let seen: { url: string; body: unknown; auth: string | null } | undefined;
    const ok = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(String(init.body)), auth: new Headers(init.headers).get("authorization") };
      return new Response(JSON.stringify({ success: true, transaction: "0xabc" }));
    }) as unknown as typeof fetch;
    const out = await submitPactCall({ function: "release", pactId: id }, { facilitatorUrl: "https://f.example/", network: "eip155:99901", apiKey: "k", fetchImpl: ok });
    expect(out).toEqual({ transaction: "0xabc", function: "release" });
    expect(seen).toEqual({ url: "https://f.example/pact/submit", body: { network: "eip155:99901", function: "release", pactId: id }, auth: "Bearer k" });

    const refuse = (async () => new Response(JSON.stringify({ success: false, errorReason: "reverted: NotReleasable" }), { status: 400 })) as unknown as typeof fetch;
    await expect(submitPactCall({ function: "release", pactId: id }, { facilitatorUrl: "https://f.example", network: "eip155:99901", fetchImpl: refuse })).rejects.toThrow(/NotReleasable/);
  });

  it("sendPactCall simulates first, so a doomed call costs nothing", async () => {
    const caller = await chain.newAccount();
    await expect(sendPactCall(chain.walletFor(caller.account), chain.publicClient, chain.addresses.pactContract, { function: "release", pactId: id })).rejects.toThrow(/PactNotFound/);
  });
});
