/**
 * The principal's budget gate (MVP): approve up to a fixed limit, or ask a handler (an interactive prompt).
 * With neither configured it refuses: an agent never spends without a limit someone chose. ROADMAP K-13.
 */
import { toUnits } from "@aeacus/core";
import type { Gate, BudgetRequest, BudgetResult } from "../types.ts";

export interface GateManualOptions {
  /** Maximum USDC (decimal) approved without asking. */
  maxAutoApproveAmount?: string;
  /** Asks a person (e.g. an interactive CLI prompt). Takes precedence over `maxAutoApproveAmount`. */
  promptHandler?: (request: BudgetRequest) => Promise<boolean> | boolean;
}

export class GateManual implements Gate {
  private readonly maxAutoApproveAmount?: bigint;
  private readonly promptHandler?: (request: BudgetRequest) => Promise<boolean> | boolean;

  constructor(options?: GateManualOptions) {
    if (options?.maxAutoApproveAmount !== undefined) this.maxAutoApproveAmount = toUnits(options.maxAutoApproveAmount);
    this.promptHandler = options?.promptHandler;
  }

  async approveBudget(request: BudgetRequest): Promise<BudgetResult> {
    if (this.promptHandler) {
      return (await this.promptHandler(request)) ? { approved: true } : { approved: false, reason: "declined by the principal" };
    }
    if (this.maxAutoApproveAmount !== undefined) {
      return toUnits(request.amount) <= this.maxAutoApproveAmount
        ? { approved: true }
        : { approved: false, reason: `${request.amount} USDC is over the auto-approve limit` };
    }
    return { approved: false, reason: "no budget policy: set maxAutoApproveAmount or a promptHandler" };
  }
}
