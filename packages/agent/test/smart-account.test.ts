import { describe, it, expect } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { revokeMessage, SmartAccountAgent } from "../src/smart-account.ts";

describe("SmartAccountAgent (P9-04, FR-A5)", () => {
  const principal = privateKeyToAccount(generatePrivateKey());
  const agentAddress = privateKeyToAccount(generatePrivateKey()).address;

  it("authorizes spends up to the cap, then rejects overspending", () => {
    const agent = new SmartAccountAgent(principal.address, agentAddress, "10");
    expect(agent.getRemainingBudget()).toBe("10");
    expect(agent.authorizeSpend("pact_1", "4").authorized).toBe(true);
    expect(agent.getRemainingBudget()).toBe("6");
    expect(agent.authorizeSpend("pact_2", "6").remaining).toBe(0n);
    expect(() => agent.authorizeSpend("pact_3", "0.000001")).toThrow(/budget exceeded/);
  });

  it("refuses spends after the allowance expires", () => {
    const agent = new SmartAccountAgent(principal.address, agentAddress, "10", 1_000);
    expect(agent.authorizeSpend("p", "1", 1_000).authorized).toBe(true);
    expect(() => agent.authorizeSpend("p", "1", 1_001)).toThrow(/expired/);
  });

  it("lets the principal truly revoke the unspent budget immediately", async () => {
    const agent = new SmartAccountAgent(principal.address, agentAddress, "50");
    agent.authorizeSpend("pact_1", "15");
    const signature = await principal.signMessage({ message: revokeMessage(agentAddress) });
    expect(await agent.revoke(signature)).toEqual({ revoked: true, unspent: "35" });
    expect(agent.isRevoked()).toBe(true);
    expect(agent.getRemainingBudget()).toBe("0");
    expect(() => agent.authorizeSpend("pact_2", "5")).toThrow(/revoked by principal/);
  });

  it("rejects a revocation signed by anyone but the principal, or for another agent", async () => {
    const agent = new SmartAccountAgent(principal.address, agentAddress, "50");
    const intruder = privateKeyToAccount(generatePrivateKey());
    await expect(agent.revoke(await intruder.signMessage({ message: revokeMessage(agentAddress) }))).rejects.toThrow(/only the designated principal/);
    await expect(agent.revoke(await principal.signMessage({ message: revokeMessage(intruder.address) }))).rejects.toThrow(/only the designated principal/);
    await expect(agent.revoke("0xdead")).rejects.toThrow(/only the designated principal/);
    expect(agent.isRevoked()).toBe(false);
  });
});
