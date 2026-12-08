import { describe, expect, it } from "vitest";
import { createDevchain } from "../src/devchain.ts";

describe("devchain", () => {
  it("boots with the contracts deployed", async () => {
    const chain = await createDevchain();
    try {
      const { account } = await chain.newAccount("12.5");
      expect(await chain.usdcBalance(account.address)).toBe(12_500_000n);
      const code = await chain.publicClient.getCode({ address: chain.addresses.pactContract });
      expect(code && code.length > 100).toBe(true);
      const t = await chain.now();
      await chain.advance(3600);
      expect(await chain.now()).toBeGreaterThanOrEqual(t + 3600);
      const served = await chain.serve();
      const res = await fetch(served.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
      expect(await res.json()).toMatchObject({ result: "0x7a69" });
    } finally {
      await chain.close();
    }
  }, 30_000);
});
