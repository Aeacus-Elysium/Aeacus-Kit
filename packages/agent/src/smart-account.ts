/**
 * Off-chain budget policy for an agent key, with a principal's true revoke (FR-A5). The principal approves a
 * budget; every spend is checked against it before the agent signs a payment; the principal ends it with a
 * signed revoke. This guards the agent's own process: the key itself can still sign, so hold only the budget
 * in the agent's wallet.
 */
import { fromUnits, toUnits } from "@aeacus/core";
import { verifyMessage, type Hex } from "viem";

export interface SmartAccountPolicy {
  principalAddress: string;
  agentAddress: string;
  budgetCap: bigint;
  spent: bigint;
  /** Unix seconds. */
  expiresAt?: number;
  isRevoked: boolean;
}

export interface SpendAuthorization {
  pactId: string;
  amount: bigint;
  authorized: boolean;
  remaining: bigint;
}

/** The message a principal signs (EIP-191) to revoke an agent. */
export function revokeMessage(agentAddress: string): string {
  return `aeacus-revoke-agent:${agentAddress.toLowerCase()}`;
}

export class SmartAccountAgent {
  private readonly policy: SmartAccountPolicy;

  constructor(principalAddress: string, agentAddress: string, initialBudget: string, expiresAt?: number) {
    this.policy = { principalAddress, agentAddress, budgetCap: toUnits(initialBudget), spent: 0n, ...(expiresAt !== undefined ? { expiresAt } : {}), isRevoked: false };
  }

  getAgentAddress(): string {
    return this.policy.agentAddress;
  }

  getPrincipalAddress(): string {
    return this.policy.principalAddress;
  }

  getRemainingBudget(): string {
    if (this.policy.isRevoked) return "0";
    const remaining = this.policy.budgetCap - this.policy.spent;
    return fromUnits(remaining > 0n ? remaining : 0n);
  }

  isRevoked(): boolean {
    return this.policy.isRevoked;
  }

  /** Authorizes spending `amount` (decimal USDC) for a pact. Fails if revoked, expired, or over budget. */
  authorizeSpend(pactId: string, amount: string, now: number = Math.floor(Date.now() / 1000)): SpendAuthorization {
    if (this.policy.isRevoked) throw new Error("SmartAccountAgent budget has been revoked by principal");
    if (this.policy.expiresAt !== undefined && now > this.policy.expiresAt) {
      throw new Error(`SmartAccountAgent allowance expired at ${new Date(this.policy.expiresAt * 1000).toISOString()}`);
    }
    const value = toUnits(amount);
    const next = this.policy.spent + value;
    if (next > this.policy.budgetCap) {
      throw new Error(`SmartAccountAgent budget exceeded: requested ${fromUnits(value)} USDC, remaining ${fromUnits(this.policy.budgetCap - this.policy.spent)} USDC`);
    }
    this.policy.spent = next;
    return { pactId, amount: value, authorized: true, remaining: this.policy.budgetCap - next };
  }

  /** Principal action: true revoke of the unspent budget. `signature` is the principal's over `revokeMessage`. */
  async revoke(signature: Hex): Promise<{ revoked: boolean; unspent: string }> {
    const ok = await verifyMessage({ address: this.policy.principalAddress as Hex, message: revokeMessage(this.policy.agentAddress), signature }).catch(() => false);
    if (!ok) throw new Error("Unauthorized: only the designated principal can revoke this agent");
    const unspent = this.policy.budgetCap - this.policy.spent;
    this.policy.isRevoked = true;
    return { revoked: true, unspent: fromUnits(unspent > 0n ? unspent : 0n) };
  }
}
