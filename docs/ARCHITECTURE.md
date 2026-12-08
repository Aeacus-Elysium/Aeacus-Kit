# Aeacus — Architecture

| | |
|---|---|
| Status | v0.3 — 2026-12-07, Elysium (EVM) |
| Scope | This repo: the Solidity contracts in `contracts/`, the TypeScript packages, the facilitator and the verifier |
| Read first | [`ARCHITECTURE_ESSENTIALS.md`](ARCHITECTURE_ESSENTIALS.md) for the short version · [`project_structure.md`](project_structure.md) for files · [`../ROADMAP.md`](../ROADMAP.md) for remaining work |
| Process | Design changes need an ADR first and must update this file, the essentials and the roadmap in the same PR ([`../AGENTS.md`](../AGENTS.md)). |

---

## 1. Principles

1. **The contract enforces the lifecycle; services only propose.** No service and no admin can move pact funds.
2. **One stage, one transaction, one event.**
3. **Hashes on-chain, data off-chain.** Conditions, evidence and envelopes live off-chain; their sha256 is what the contract and the signatures commit to.
4. **Say what each mode really guarantees.** Exact-refund refunds are seller-cooperative; only escrow guarantees the buyer's money.
5. **Every signature is bound to one deployment.** EIP-712 under the domain `{name: "Aeacus", version: "1", chainId, verifyingContract: AeacusPact}`; pact ids include the chain id and the contract address.
6. **Agents need no gas.** The buyer signs Permit2 messages; the facilitator submits and pays HYPE.
7. **The receipt is the permanent record.** Terminal transitions become receipt leaves anchored in `AeacusReceiptAnchor`.
8. **Nothing that moves money has a default.** No default payee, delivery key, verifier, token or contract; mainnet needs an explicit `AEACUS_CONFIRM_REAL_FUNDS=true`.

## 2. Settlement modes

| Mode | x402 scheme | Money | Buyer guarantee | Seller guarantee |
|---|---|---|---|---|
| **Exact-refund** | `pact-exact` | `AeacusPact.payWithPermit2` moves `amount` from the buyer straight to the seller and records the payment (`Paid`). DENY → the seller refunds from its `AeacusRefundVault` float | **Seller-cooperative**, bounded by the float and the refund window | Paid up front |
| **Escrow** | `pact` | `AeacusPact.openWithPermit2` locks `cap` in the contract. ALLOW → seller is paid `actual ≤ amount`, rest returned; DENY, silence (`refund`) or a missed settle deadline → buyer gets everything back | **Guaranteed** by the contract | **Guaranteed** once ALLOW (or a signed usage voucher) is recorded |

**Metered pacts** are escrow pacts with a `meterKey` and a `unitPrice`. They skip the verifier: the
buyer's signed cumulative usage voucher is the proof.

## 3. System context

```mermaid
flowchart LR
  subgraph Agent side
    A[AI agent]
    MCP[@aeacus/mcp · ai-tools]
    AG[@aeacus/agent]
  end
  subgraph Seller side
    API[Seller endpoint]
    MW[@aeacus/seller]
  end
  subgraph Aeacus services
    FAC[Facilitator<br/>pact + pact-exact · /pact/submit]
    VER[Verifier<br/>Witness verdict-v1]
    DB[(Postgres)]
  end
  subgraph Elysium
    PACT[AeacusPact]
    RV[AeacusRefundVault]
    REG[AeacusSellerRegistry]
    RA[AeacusReceiptAnchor]
    P2[Permit2]
    USDC[USDC]
  end
  A --> MCP --> AG
  AG -->|request / 402 / retry with Permit2 signature| API
  API --- MW
  MW -->|/verify /settle| FAC
  FAC -->|openWithPermit2 / payWithPermit2| PACT --> P2 --> USDC
  AG -->|evidence + delivery receipt| VER
  VER -->|reads terms, delivery key| PACT
  VER --> REG
  VER -->|recordVerdict via /pact/submit| FAC
  VER --> DB
  MW -->|exact-refund refund| RV --> USDC
  MW -->|settleBySig / closeMeterBySig via /pact/submit| FAC
```

## 4. On-chain design

### 4.1 Contracts

| Contract | Admin | Purpose |
|---|---|---|
| `AeacusPact` | Two-step admin; can only `setVerifier` (for pacts opened afterwards) and transfer admin. **No fund access** | Escrow, exact-payment records, verdicts, metering, deadlines |
| `AeacusRefundVault` | None | One float per seller (merchant); refunds only to the buyer of a recorded exact payment, inside the merchant's refund window, never more than was paid |
| `AeacusSellerRegistry` | None | Each seller publishes its delivery key and challenge URL from its own address |
| `AeacusReceiptAnchor` | Admin names anchorers | Merkle roots of receipt leaves; anchoring moves no funds |
| USDC | — | The only token (`AeacusPact.token`, immutable); 6 decimals |
| Permit2 | — | `0x000000000022D473030F116dDEE9F6B43aC78BA3`; signature-based transfers with a witness |

Solidity 0.8.28, OpenZeppelin 5.6 (`EIP712`, `SignatureChecker`, `SafeERC20`, `ReentrancyGuard`),
EVM target `cancun` (OpenZeppelin uses `MCOPY`; the deploy preflight executes `PUSH0`, `TSTORE` and
`MCOPY` on the target chain before deploying).

### 4.2 Types (`contracts/src/AeacusPact.sol`)

- `State`: `None 0, Funded 1, Allowed 2, Denied 3, Settled 4, Released 5, Paid 6`.
- `Silence`: `Refund 1` (anyone may release after the verdict deadline), `Pay 2` (the seller may settle up to `cap`).
- `Verdict`: `Allow 1, Deny 2`.
- `OpenParams { buyer, seller, cap, nonce, conditionHash, unitPrice, meterKey, silence, verdictDeadline, settleDeadline }`: the escrow terms; the buyer's Permit2 signature has them as its witness.
- `PayParams { buyer, seller, amount, nonce, conditionHash }`: an exact payment.
- `Pact`: the stored pact, including a **snapshot of the verifier at open**, `allowedAmount`, `paidToSeller`, `returnedToBuyer` and the verdict's `envelopeHash`.
- `VerdictAttestation { pactId, conditionHash, envelopeHash, verdict, amount, issuedAt }`.

The TypeScript mirror is `@aeacus/core` (`hashing.ts`, `schemas.ts`, `x402.ts`).

### 4.3 Identifiers and hashing

- `conditionHash = sha256(canonical JSON of the condition)` (sorted keys, no whitespace; `canonicalize` in `hashing.ts`).
- `nonce = uint64(first 8 bytes of sha256(idempotencyKey))`: retries of one purchase reuse one pact.
- `pactId = keccak256(abi.encode(chainId, pactContract, buyer, seller, nonce, conditionHash))` (`pactIdFor`). Printed as 64 hex characters without `0x`.
- Permit2 nonce derived from the pact id, so a signed payment can settle at most once even if two facilitators race.
- EIP-712 types: `VerdictAttestation`, `UsageVoucher(pactId, units)`, `SettleAuthorization(pactId, actual, deadline)`, `CloseMeterAuthorization(pactId, units, deadline)`, `Delivery(pactId, bodySha256)`.
- Receipt leaf: `sha256("aeacus-receipt-v1" ‖ pactId ‖ uint32 transition ‖ uint256 toSeller ‖ uint256 toBuyer ‖ envelopeHash ‖ uint64 timestamp)`; transitions `1 Paid, 2 Settled, 3 Released, 4 Refunded`.
- Merkle node: `sha256(min(a, b) ‖ max(a, b))`; an unpaired node is promoted. Pinned by the Accensa conformance vectors and checked against `AeacusReceiptAnchor.computeRoot`.

`packages/testing/test/parity.test.ts` checks every hash and typed-data digest against the compiled contract.

### 4.4 Entrypoints

| Function | Caller | Effect |
|---|---|---|
| `openWithPermit2(params, permitNonce, permitDeadline, signature)` | anyone (the facilitator) | Pulls `cap` via Permit2 with the terms as witness → `Funded` |
| `open(params)` | the buyer | Same, from an ERC-20 approval |
| `payWithPermit2(params, …)` / `pay(params)` | anyone / the buyer | Pays `amount` to the seller, records `Paid` |
| `recordVerdict(pactId, attestation, signature)` | anyone | Checks the snapshotted verifier's EIP-712 signature → `Allowed` / `Denied` |
| `settle(pactId, actual)` / `settleBySig(…)` | seller / anyone with the seller's signature | Pays `actual ≤ allowedAmount`, returns the rest → `Settled` |
| `closeMeter(pactId, units, voucher)` / `closeMeterBySig(…)` | seller / relayed | Pays `units × unitPrice ≤ cap`, returns the rest → `Settled` |
| `release(pactId)` | anyone | Returns `cap` to the buyer when Denied, past `settleDeadline`, or silent (`Refund`) past `verdictDeadline` → `Released` |
| `claim()` | anyone owed | Withdraws, to the caller only, an amount a failed transfer deferred |
| `setVerifier`, `transferAdmin`, `acceptAdmin` | admin | Config only |

### 4.5 Invariants (tested in `contracts/test/AeacusPact.t.sol`)

1. Exactly one terminal state per escrow pact: `Settled` or `Released`.
2. At terminal, `paidToSeller + returnedToBuyer == cap`.
3. The admin can never move funds or change an open pact.
4. One verdict per pact. Metered pacts never take a verdict.
5. `release` only ever pays the buyer.
6. `buyer ≠ seller` (`SelfDealing`).

### 4.6 Events

`Opened`, `Paid`, `VerdictRecorded`, `Settled`, `MeterClosed`, `Released`, `PaymentDeferred`, `Claimed`,
`VerifierSet`, `AdminTransferStarted`, `AdminTransferred`; `pactId` is the first indexed topic of every
pact event.

### 4.7 Errors

Custom errors only (`InvalidState`, `BadSignature`, `VerdictWindowClosed`, `SettleWindowClosed`,
`NotReleasable`, `AttestationMismatch`, `SelfDealing`, …). `@aeacus/contracts-client` decodes them.

### 4.8 Failed transfers

If a payout transfer fails (for example, USDC blocks an account), the amount is recorded in `owed` and
`PaymentDeferred` is emitted instead of reverting, so one frozen party cannot lock the other's funds.
The owed party withdraws later with `claim()`, which pays only the caller, so a blocklisted account cannot route its funds around the blocklist.

### 4.9 Exact-refund footprint

An exact payment is one `payWithPermit2` transaction: the seller is paid and the contract records
`Paid` with the condition hash, so a refund can be checked against a real payment.

## 5. Flows

### 5.1 Exact-refund

1. The agent requests the resource; the seller middleware answers `402` with scheme `pact-exact` and `extra.aeacus` (condition, delivery key, verifier, pact contract, chain id, refund window).
2. The agent checks the terms (chain, pact contract, price ≤ its cap, expected seller), freezes the condition hash and signs a Permit2 `PayParams` witness transfer.
3. The seller's middleware sends it to the facilitator: `/verify` simulates `payWithPermit2`, `/settle` submits it. The seller is paid.
4. The seller serves the body with `X-Aeacus-Delivery` and `X-Aeacus-Pact`.
5. The agent asks the verifier for a verdict. On DENY the seller's refund hook calls `AeacusRefundVault.refund` (merchant or its refund-only key), which pays the buyer of record.
6. Non-delivery: the verifier asks the seller's challenge URL (from the registry); only an explicit `delivered: false` produces a DENY without a receipt (ADR-020, ADR-025).

### 5.2 Escrow with verdict

1. As above, with scheme `pact`, silence policy and deadlines (`verdictSeconds`, `settleSeconds`) in the terms.
2. The agent signs a Permit2 `OpenParams` witness transfer; the facilitator submits `openWithPermit2`. `cap` is locked.
3. The seller delivers with a signed receipt.
4. The verifier reads the pact from the chain (ADR-019), judges, signs one `VerdictAttestation` and submits `recordVerdict` through `/pact/submit`.
5. On ALLOW the seller settles (`settleBySig` through the facilitator); on DENY anyone releases.

### 5.3 Metered escrow (signed usage)

1. The agent's SDK creates a per-pact `meterKey` and opens a pact with `unitPrice` and `meterKey`.
2. As units are consumed, the SDK's background loop signs cumulative `UsageVoucher{pactId, units}` and sends it to the seller. It never signs `units × unitPrice > cap`.
3. The seller keeps the latest voucher and closes the pact with `closeMeter` / `closeMeterBySig`; the contract checks one signature.
4. If the buyer stops signing, the seller loses at most one unit; if the seller never closes, the buyer recovers everything after `settleDeadline`.

### 5.4 Deadlines and silence policy

- `verdictDeadline`: last second for `recordVerdict`. Default 600 s after open.
  - `open` refuses a verdict deadline less than `MIN_VERDICT_WINDOW` (15 s) away.
  - The buyer's Permit2 signature expires within half the verdict window, and the facilitator refuses a later
    one. So whoever holds a signed payment, the seller included, can't open the pact so late that no verdict
    could land.
- `settleDeadline`: last second for `settle` / `closeMeter`. Default 3600 s after open; bounded by `maxPactDuration`.
- Verifier silent past `verdictDeadline` → `Silence.Refund` (default) lets anyone `release`; `Silence.Pay` lets the seller `settle` up to `cap`. The buyer sees the policy in the 402 before paying.

### 5.5 Disputes

`aeacus_dispute` files the next free `dispute-<n>` milestone with new evidence; the verifier signs a new
envelope. On-chain verdicts are final, so a reversed verdict is paid back through the seller's refund
vault (seller-cooperative in both modes).

## 6. Off-chain components

### 6.1 `@aeacus/agent`

```ts
const offer  = await readOffer(url);                                   // 402 terms, checked
const pact   = await agent.buy(listing, { condition, idempotencyKey }); // Permit2 signature → body + receipt
const result = await agent.await(pact, { until: "terminal" });
const status = await agent.pact(pact.id);                               // read from the chain
const cert   = await agent.certificate(pact.id);
```

Metering runs as a background loop in the SDK, not through MCP tool calls.

### 6.2 Agent wallet and budget

- `aeacus agent-create` prints a fresh key and address; it needs USDC only, never gas.
- `aeacus agent-topup` moves USDC from a funder, after checking the funder holds enough USDC and HYPE.
- **Balance = ceiling.** Budgets are topped up in small amounts; an optional manual gate approves budgets.

### 6.3 `@aeacus/seller`

```ts
app.get("/translate", pact({
  mode: "escrow",                              // or "exact-refund"
  price: "0.25", asset: "USDC",
  condition: (req) => ({ kind: "document.translation", lang: req.query.to, minPages: 1 }),
  silence: "refund",                           // escrow only
  deadlines: { verdictSeconds: 600, settleSeconds: 3600 },
  refundWindowSeconds: 86_400,
}), handler);
```

Responsibilities: 402 with `extra.aeacus`; payments verified and settled by the facilitator before
anything is served; EIP-712 `X-Aeacus-Delivery` on every paid response; refuse service once a pact is
terminal; refund hook on DENY (exact-refund); auto-settle on ALLOW (escrow); a delivery ledger and
challenge endpoint for non-delivery claims; `runStartupChecks()` against the chain. Keys can live in a
KMS behind `KMS_ENDPOINT`.

### 6.4 Facilitator (`services/facilitator`)

- `/verify`: decode the payload, require scheme and network to match, `payTo == seller`, amount equal to the requirement, condition hash and deadlines within bounds, the facilitator not a party, the pact id unused, a valid Permit2 signature from the buyer with the exact terms as witness, and a successful simulation.
- `/settle`: submit `openWithPermit2` / `payWithPermit2`, paying the gas; return the transaction hash and the pact id.
- `POST /pact/submit`: relay `recordVerdict`, `settleBySig`, `closeMeterBySig` and `release` on the configured pact contract only. API keys (`FACILITATOR_API_KEYS`) and a per-minute rate limit.
- `GET /supported`, `GET /health` (network, pact contract, relayer address).

### 6.5 Verifier service (`services/verifier`)

- **Terms come from the chain (ADR-019):** before judging, the verifier checks `conditionHash = hash(condition)` and the derived pact id, reads the pact (buyer, seller, cap, condition hash, state), and accepts only a delivery key that is the seller's address or the key it published in `AeacusSellerRegistry`. Mismatches are refused; an unreadable chain is a `503`. Nothing is signed for terms a caller chose.
- `POST /v1/verdicts`: verify the delivery receipt → hash-check evidence → model reads into a strict zod schema (provider and model pinned in config, explicit reasoning effort where supported, structured output) → **deterministic rules decide** (`rules/<condition kind>.ts`) → Witness verdict-v1 envelope (model ID, effort, hash of raw model output) → for escrow, sign one `VerdictAttestation` and submit it via `/pact/submit`.
- **Rules:** each condition kind has a pure rule set. `document.translation` pays pro rata when fewer pages than `minPages` arrive. `file.sha256`, `json.schema` and `http.ok` are decided without a model.
- **A model refusal yields no verdict:** the pact falls back to its silence policy.
- **At most one verdict per pact and milestone** (unique key in the store).
- `GET /v1/envelopes/:sha256`, `GET /health` (address, store kind, verdict counters).

### 6.6 Receipt anchoring

Terminal transitions become receipt leaves (§4.3). An anchorer named by the anchor's admin batches them
into a Merkle root with `AeacusReceiptAnchor.anchor(root, leafCount)`; certificates carry the leaf and
proof and verify with `verifyReceipt`. The hosted anchoring service is ROADMAP E-16.

### 6.7 MCP server

`aeacus_find_sellers` · `aeacus_buy` · `aeacus_get_pact` · `aeacus_dispute` · `aeacus_get_certificate`.

## 7. Data models

### 7.1 On-chain — §4.2.

### 7.2 TypeScript (`@aeacus/core`, zod)

`PactTerms`, `AeacusExtra` (the 402's `extra.aeacus`), `DeliveryReceipt`, `VerdictAttestation`,
`UsageVoucher`, `EvidenceItem`, `SellerListing`, `Certificate`. Addresses are `0x` EVM addresses
(compared case-insensitively with `sameAddress`); hashes are 64 lowercase hex characters without `0x`;
amounts are decimal strings with up to 6 decimals in TypeScript and `uint256` base units on-chain and on
the wire (`toUnits` / `fromUnits` in `amounts.ts`).

### 7.3 Postgres

The verifier stores envelopes keyed by their sha256 and verdicts unique per `(pactId, milestone)`.

## 8. Interfaces

### 8.1 402 response — escrow example

```json
{
  "x402Version": 2,
  "accepts": [{
    "scheme": "pact",
    "network": "eip155:99901",
    "asset": "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65",
    "amount": "1000000",
    "payTo": "0xSELLER…",
    "maxTimeoutSeconds": 120,
    "extra": { "aeacus": {
      "version": 1, "mode": "escrow",
      "condition": { "kind": "document.translation", "lang": "pt", "minPages": 1 },
      "deliveryKey": "0x…", "verifier": "0x…", "verifierUrl": "https://verifier.example",
      "pactContract": "0x…", "chainId": 99901, "silence": "refund",
      "deadlines": { "verdictSeconds": 600, "settleSeconds": 3600 },
      "refundWindowSeconds": 86400
    } }
  }]
}
```

Exact-refund uses `"scheme": "pact-exact"` with `mode: "exact-refund"`.

### 8.2 Headers

| Header | Direction | Content |
|---|---|---|
| `PAYMENT-SIGNATURE` | agent → seller | x402 v2 payment payload (Permit2 signature and terms) |
| `PAYMENT-RESPONSE` | seller → agent | x402 v2 settlement (transaction hash) |
| `X-Aeacus-Pact` | seller → agent | The pact id |
| `X-Aeacus-Delivery` | seller → agent | `sha256=<body hash>; sig=<0x EIP-712 Delivery signature>` |

### 8.3 Verifier

`POST /v1/verdicts` · `GET /v1/envelopes/:sha256` · `GET /health`.

### 8.4 Facilitator

`GET /supported` · `POST /verify` · `POST /settle` · `POST /pact/submit` · `GET /health`; see
[facilitator-api.md](facilitator-api.md).

### 8.5 Certificates

`agent.certificate(pactId)` reads from `CERTIFICATE_URL`; a certificate is `pending` until its receipt
leaf is anchored.

### 8.6 Adapters

```ts
interface Discovery  { search(q: SearchQuery): Promise<SellerListing[]> }        // Bazaar listings
interface Reputation { rank(l: SellerListing[]): Promise<RankedListing[]> }     // identity, weighting
interface Gate       { approveBudget(r: BudgetRequest): Promise<BudgetResult> } // manual
interface Wallet     { address(): `0x${string}`; readonly signer: TypedDataSigner }   // keypair
interface Verifier   { requestVerdict(i: VerdictInput): Promise<VerdictOutput>; verifyEnvelope(ref: string): Promise<boolean> }
```

Settlement and metering are part of `@aeacus/agent`, not adapters.

## 9. Security model

| Threat | Control |
|---|---|
| Operator or admin takes funds | No admin path to funds (invariant 3); the verifier is snapshotted per pact |
| Forged or replayed verdict | EIP-712 signature bound to chain id, contract, pact id and condition hash, from the snapshotted verifier |
| Conflicting verdicts | One verdict per pact on-chain; unique `(pactId, milestone)` in the verifier |
| Verifier key compromise | Exposure limited to open pacts until their `verdictDeadline`; `setVerifier` for new pacts. Keep verdict windows short |
| Replayed payment | Permit2 nonce derived from the pact id; pact id unused check; Permit2 deadline |
| Facilitator changes terms | The buyer's Permit2 witness is the full `OpenParams` / `PayParams`; any change breaks the signature |
| Seller fakes delivery / buyer fakes non-delivery | EIP-712 delivery receipt over the exact body, by the key the seller published |
| Prompt injection in evidence | Strict schema; deterministic rules decide; free text ignored |
| Seller never settles | Anyone can `release` after `settleDeadline` |
| Frozen account blocks a payout | The amount is deferred to `owed` and claimable; the other party is still paid |
| Facilitator abuse | Scheme validation (§6.4), API keys, rate limits; the relayer key holds only HYPE |
| Self-dealing | `buyer ≠ seller` on-chain; reputation weighting |
| Hot seller keys | KMS behind `KMS_ENDPOINT`; refund-only key in the vault |
| Misconfiguration | Startup checks against the chain; mainnet needs `AEACUS_CONFIRM_REAL_FUNDS=true`; deploy preflight |

## 10. Gas

Agents never pay gas. The facilitator pays for `open`/`pay`, `recordVerdict` and relayed settles and
releases; monitor its HYPE balance. Sellers that call `settle`, `refund` or `setDeliveryKey` directly
pay their own gas.

## 11. Tech stack

| Layer | Choice |
|---|---|
| Contracts | Solidity 0.8.28, OpenZeppelin 5.6, Hardhat 3, EVM `cancun` |
| Runtime | Node.js 24, TypeScript strict, pnpm workspaces, `zod` 4 |
| Chain client | viem 2 |
| x402 | `@x402/core` 2.28 (v2 headers); schemes `pact` and `pact-exact` |
| HTTP | Hono (verifier, facilitator); Express and Hono seller middleware |
| MCP | `@modelcontextprotocol/sdk` |
| Models | A configurable LLM behind one adapter; provider, model ID and effort recorded in each envelope |
| Data | PostgreSQL; an HTTPS evidence store |
| Testing | Hardhat tests, Vitest against a real in-process EVM, multi-process devnet e2e, live Elysium e2e |

## 12. Environments

| Env | Chain id | Notes |
|---|---|---|
| local | 31337 | `pnpm devnet`, `@aeacus/testing`; fake time via `chain.advance` |
| Elysium testnet | 99801 | Public testing |
| Elysium mainnet | 99901 | `AEACUS_CONFIRM_REAL_FUNDS=true`; the deploy script refuses an EOA admin unless overridden; audit first |

## 13. Testing strategy

- Contracts: every entrypoint and error, the invariants of §4.5, deadlines with time travel, Permit2 witness transfers.
- Hashing: TypeScript digests checked against the compiled contract (`packages/testing/test/parity.test.ts`); Merkle against the Accensa vectors.
- Packages and services: every test runs against a real EVM with the deployed contracts, the real facilitator and the real verifier (`@aeacus/testing`), not mocks of them.
- E2E: `pnpm e2e:devnet` runs exact-allow, exact-refund, escrow-allow, escrow-deny and escrow-silence with each service as its own process; `pnpm e2e:elysium` runs the same against a live deployment.
- Verifier: labelled ALLOW/DENY eval set per condition kind; CI fails below the accuracy threshold.

## 14. Observability

JSON logs with the pact id; verdict counters on the verifier's `/health`; the facilitator's relayer
address on its `/health` (alert on a low HYPE balance); `aeacus canary` for a full purchase on a schedule.

## 15. Decision log

ADRs in [`adr/`](adr): ADR-004 (facilitator schemes), ADR-018 (envelope hash), ADR-019 (verdict terms
from the chain), ADR-020 (non-delivery needs the seller), ADR-025 (seller challenge endpoint).
