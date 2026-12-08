# Aeacus — Product Requirements Document

| | |
|---|---|
| Status | v0.3 — 2026-12-07 |
| Network | Elysium (EVM, chain id 99901; testnet 99801) |
| Repo | `Aeacus-Elysium/Aeacus-Kit`: contracts, packages, facilitator, verifier |

## 1. Summary

Aeacus makes purchases by AI agents accountable. A purchase becomes a **pact**: the condition is frozen
before payment, the seller signs what it delivered, a verifier judges it, and the contract pays the seller
only what the verdict allows. Everything else goes back to the buyer.

## 2. Problem

Agents can pay for things over HTTP today (x402), but an agent purchase has no recourse: once USDC has
moved, a wrong, partial or missing delivery costs the buyer the full price. Humans have chargebacks;
agents have nothing.

## 3. Goals and non-goals

### Goals
- **G1.** A buyer's money in escrow can only go to the seller on a verdict (or an agreed silence policy), and otherwise always returns to the buyer.
- **G2.** Integrating is one middleware call for a seller and one function (or MCP tool) for an agent.
- **G3.** Every verdict is signed, re-checkable and traceable to the model and rules that produced it.
- **G4.** Agents never need the gas token.

### Non-goals (v1)
- Allowance-based payments (`upto`).
- A wallet product: agents use funded keys or a KMS; humans use their existing wallet.
- Human review of verdicts.

## 4. Users

| User | Wants |
|---|---|
| **Agent builder** | Let an agent buy things safely, within a budget, with proof of what happened |
| **Principal** | Fund an agent once with USDC; never manage gas; see every pact |
| **Seller** | Sell to agents, get paid fast, refund only when the delivery was really wrong |
| **Verifier operator** | Judge deliveries with a model without the model deciding who gets paid |

## 5. Modes and lifecycle

- **Exact-refund** (`pact-exact`): paid to the seller up front; refunds from the seller's vault float. Seller-cooperative.
- **Escrow** (`pact`): the cap is locked; the verdict decides the split; silence and deadlines return it to the buyer.
- **Metered escrow**: signed usage vouchers instead of a verdict.

States: `Funded → Allowed | Denied → Settled | Released`; exact payments are `Paid`.

## 6. Functional requirements

Priority: **P0** = MVP · **P1** = v1 · **P2** = later.

### 6.1 Discovery
| ID | Requirement | P |
|---|---|---|
| FR-D1 | Agents search sellers via Bazaar-style listings and filter to Aeacus-protected resources. | P0 |
| FR-D2 | Listings show mode, verifier, silence policy, deadlines and refund window. | P0 |
| FR-D3 | Ranking by reputation weighted by unique buyers, account age and amount; self-purchases ignored. | P2 |

### 6.2 Budget
| ID | Requirement | P |
|---|---|---|
| FR-A1 | `aeacus agent-create` creates an agent key; it needs USDC only, never gas. | P0 |
| FR-A2 | The principal funds the agent with the budget; the agent's balance is the ceiling. | P0 |
| FR-A3 | Budgets are topped up in small amounts; "revoke" means stop topping up. | P0 |
| FR-A4 | A spending gate approves budgets before purchases. | P1 |

### 6.3 Payment
| ID | Requirement | P |
|---|---|---|
| FR-P1 | Seller 402 responses carry `extra.aeacus` (mode, condition, delivery key, verifier, pact contract, chain id, deadlines, silence, refund window). | P0 |
| FR-P2 | Exact-refund pays with the `pact-exact` scheme; escrow with `pact`. Both are Permit2 signatures over the full terms. | P0 |
| FR-P3 | The facilitator verifies the signature and the terms, then submits; "settle" funds the escrow before delivery. | P0 |
| FR-P4 | Gas is paid by the facilitator; the buyer needs only USDC. | P0 |
| FR-P5 | Retries never create a second pact: `nonce` derives from an idempotency key. | P0 |
| FR-P6 | Rejected at open: zero amount, buyer = seller, tokens other than the configured USDC, deadlines out of bounds, reused pact ids. | P0 |
| FR-P7 | The agent refuses terms on another chain, for another pact contract, or above its price cap. | P0 |

### 6.4 Delivery and verification
| ID | Requirement | P |
|---|---|---|
| FR-V1 | The condition is frozen by hash before payment. | P0 |
| FR-V2 | Every paid response carries a seller-signed (EIP-712) delivery receipt over the exact body. | P0 |
| FR-V3 | **The buyer** submits evidence (body + delivery receipt) to the verifier. | P0 |
| FR-V4 | Verdicts are ALLOW/DENY with an amount (partial delivery) and criteria scores, in Witness verdict-v1 envelopes. | P0 |
| FR-V5 | Deterministic rules decide; the model only reads into a structured output (pinned model and explicit effort; model ID, effort and raw-output hash recorded). A model refusal produces no verdict. | P0 |
| FR-V6 | Non-delivery: DENY only on an explicit answer from the pact's own seller's challenge endpoint; without one there is no verdict and the silence policy decides (ADR-020). | P0 |
| FR-V7 | Each route can set `verify.minAmount`; below it, pacts are receipted but not verified. | P0 |
| FR-V8 | At most one verdict per pact; one verifier, snapshotted per pact, rotatable for new pacts. | P0 |
| FR-V9 | Anyone can check an envelope with one CLI command. | P0 |
| FR-V10 | Evidence retention limit, redaction hook, and disclosure of what is sent to the model. | P1 |

### 6.5 Settlement, deadlines, refunds
| ID | Requirement | P |
|---|---|---|
| FR-S1 | Escrow: ALLOW → seller settles `actual ≤ amount`; the remainder returns to the buyer in the same transaction. | P0 |
| FR-S2 | Escrow: DENY → anyone can release the full escrow to the buyer. | P0 |
| FR-S3 | Escrow has a verdict deadline and a settle deadline; with no verdict, the agreed silence policy applies (refund by default, or pay). | P0 |
| FR-S4 | Escrow: any pact still open after its settle deadline can be released to the buyer by anyone. | P0 |
| FR-S5 | Exact-refund: DENY or partial delivery → the seller middleware refunds through `AeacusRefundVault` automatically. | P0 |
| FR-S6 | Disputes after a terminal state trigger re-verification within the refund window; a reversed verdict refunds via the vault (seller-cooperative). | P1 |
| FR-S7 | Seller keys can be held in a KMS, never on disk. | P1 |

### 6.6 Metering
| ID | Requirement | P |
|---|---|---|
| FR-M1 | Sellers declare a metered route (unit, unit price) in escrow mode. | P1 |
| FR-M2 | The buyer's SDK signs cumulative usage vouchers with a per-pact key and never signs beyond the cap. | P1 |
| FR-M3 | The seller closes the meter with the latest voucher; one signature check on-chain; no verdict needed. | P1 |

### 6.7 Receipts
| ID | Requirement | P |
|---|---|---|
| FR-R1 | One receipt leaf per terminal transition (a pact can be paid and later refunded). | P0 |
| FR-R2 | Leaves are anchored in batches in `AeacusReceiptAnchor`; certificates show `pending` until anchored. | P1 |
| FR-R3 | Certificates verify offline and on-chain (`verifyReceipt`). | P1 |

### 6.8 Interfaces
| ID | Requirement | P |
|---|---|---|
| FR-I1 | TypeScript SDK (`@aeacus/agent`, `@aeacus/seller`). | P0 |
| FR-I2 | MCP tools: find sellers, buy, get pact, dispute, get certificate. | P0 |
| FR-I3 | Express and Hono middleware. | P0 |
| FR-I4 | Tools for agent frameworks (Vercel AI SDK, LangChain.js, OpenAI Agents SDK). | P1 |

### 6.9 Add-ons
| ID | Requirement | P |
|---|---|---|
| FR-X1 | Metered pay-per-minute demo on escrow metering. | P1 |
| FR-X2 | Reputation ranking adapter. | P2 |
| FR-X3 | Proof-of-purchase reviews: buyer commitments added in delayed, shuffled batches. | P2 |

## 7. Non-functional requirements

| Area | Requirement |
|---|---|
| Custody | No admin path to funds; mainnet only after an external audit (ROADMAP E-11) |
| Safety | Mainnet requires `AEACUS_CONFIRM_REAL_FUNDS=true`; services refuse incomplete or inconsistent config |
| Latency | Escrow funding in one block; verification < 30 s for documents |
| Interoperability | Standard x402 v2; Permit2; EIP-712; Witness verdict-v1 |
| Licensing | Apache-2.0; every source credited in `NOTICE` |

## 8. Success metrics

| Metric | Target |
|---|---|
| Scenarios passing in `e2e:elysium` nightly | 100% |
| Verifier accuracy on the labelled eval sets | ≥ 90% |
| Funds lost to a contract bug | 0 |

## 9. Release plan

| Release | Scope |
|---|---|
| **0.3 (this)** | Contracts, packages, facilitator and verifier on Elysium; devnet e2e |
| **0.4** | Audit; testnet deployment with nightly e2e; hosted facilitator and verifier |
| **1.0** | Mainnet with a multisig admin; npm packages; receipt anchoring service |

## 10. Dependencies

| Dependency | Used for |
|---|---|
| Permit2 (`0x000000000022D473030F116dDEE9F6B43aC78BA3`) | Gasless, signature-based USDC transfers |
| USDC on Elysium | The only token |
| An LLM provider | The verifier's reading |
| Witness verdict-v1 | The envelope format |

## 11. Risks

| Risk | Mitigation |
|---|---|
| Contract bug | Invariant tests, audit before mainnet, no admin path to funds |
| Verifier key compromise | Short verdict windows; `setVerifier` for new pacts; KMS-held key |
| Facilitator relayer drained of gas | Monitor its HYPE balance; it holds no USDC |
| Seller refuses exact-refund refunds | Documented as seller-cooperative; escrow for guarantees |

## 12. Open questions

1. Who operates verifiers on mainnet, and how is the verifier key held? See [verifier-ops-and-keys.md](verifier-ops-and-keys.md).
2. Default deadlines: 600 s to the verdict, 3600 s to settle (`DEFAULT_DEADLINES`); per-kind overrides in the seller package. Revisit with mainnet latency data.
3. Receipt anchoring: who runs the anchorer, and how often it anchors (ROADMAP E-16).
