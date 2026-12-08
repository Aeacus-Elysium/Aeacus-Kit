import { describe, expect, it } from "vitest";
import type { NetworkConfigError} from "../src/network.ts";
import { assertChainId, caip2, chainIdFromCaip2, ELYSIUM_MAINNET, loadNetworkConfig, PERMIT2_ADDRESS } from "../src/network.ts";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const valid = {
  AEACUS_NETWORK: "elysium-testnet",
  ELYSIUM_RPC_URL: "https://rpc.example",
  USDC_ADDRESS: A,
  PACT_CONTRACT_ADDRESS: B,
  RECEIPT_ANCHOR_ADDRESS: B,
  FACILITATOR_URL: "https://facilitator.example",
};

describe("loadNetworkConfig", () => {
  it("loads a complete testnet config with the canonical Permit2", () => {
    const config = loadNetworkConfig(valid);
    expect(config).toMatchObject({ network: "elysium-testnet", chainId: 99801, permit2: PERMIT2_ADDRESS, pactContract: B });
    expect(config.refundVault).toBeUndefined();
  });

  it("includes the optional contracts", () => {
    const config = loadNetworkConfig({ ...valid, REFUND_VAULT_ADDRESS: A, SELLER_REGISTRY_ADDRESS: B, PERMIT2_ADDRESS: A });
    expect(config).toMatchObject({ refundVault: A, sellerRegistry: B, permit2: A });
  });

  it("rejects a CHAIN_ID that contradicts the network", () => {
    expect(() => loadNetworkConfig({ ...valid, CHAIN_ID: "99901" })).toThrow(/does not match/);
    expect(loadNetworkConfig({ ...valid, CHAIN_ID: "99801" }).chainId).toBe(99801);
  });

  it("reports every problem at once", () => {
    try {
      loadNetworkConfig({ AEACUS_NETWORK: "stellar", ELYSIUM_RPC_URL: "not a url", USDC_ADDRESS: "x" });
      expect.unreachable();
    } catch (e) {
      const problems = (e as NetworkConfigError).problems.join("\n");
      expect((e as NetworkConfigError).problems.length).toBeGreaterThanOrEqual(5);
      expect(problems).toMatch(/AEACUS_NETWORK must be one of/);
      expect(problems).toMatch(/USDC_ADDRESS is not an EVM address/);
      expect(problems).toMatch(/ELYSIUM_RPC_URL is not an http/);
      expect(problems).toMatch(/PACT_CONTRACT_ADDRESS is not set/);
    }
  });

  it("requires AEACUS_CONFIRM_REAL_FUNDS=true on Elysium mainnet", () => {
    const mainnet = { ...valid, AEACUS_NETWORK: "elysium", ELYSIUM_RPC_URL: ELYSIUM_MAINNET.rpcUrl };
    expect(() => loadNetworkConfig(mainnet)).toThrow(/AEACUS_CONFIRM_REAL_FUNDS/);
    expect(loadNetworkConfig({ ...mainnet, AEACUS_CONFIRM_REAL_FUNDS: "true" }).chainId).toBe(99901);
  });
});

describe("CAIP-2", () => {
  it("round-trips eip155 ids and refuses others", () => {
    expect(caip2(99901)).toBe("eip155:99901");
    expect(chainIdFromCaip2("eip155:99901")).toBe(99901);
    expect(chainIdFromCaip2("stellar:pubnet")).toBeNull();
  });
});

describe("assertChainId", () => {
  const rpc = (result: unknown, ok = true) =>
    (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: ok ? 200 : 500 })) as unknown as typeof fetch;
  it("passes when the RPC serves the expected chain", async () => {
    await expect(assertChainId("https://rpc", 99901, rpc("0x1863d"))).resolves.toBeUndefined();
  });
  it("fails on another chain or a broken RPC", async () => {
    await expect(assertChainId("https://rpc", 99901, rpc("0x7a69"))).rejects.toThrow(/serves chain 31337/);
    await expect(assertChainId("https://rpc", 99901, rpc(undefined, false))).rejects.toThrow(/could not read/);
  });
});
