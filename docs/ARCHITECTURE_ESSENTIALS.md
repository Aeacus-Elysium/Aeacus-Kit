# Aeacus — Architecture Essentials (v0.3, Elysium)

> Quick reference for agents. Critical decisions only. Details: [`ARCHITECTURE.md`](ARCHITECTURE.md) (section numbers in brackets). Files: [`project_structure.md`](project_structure.md). Work: [`../ROADMAP.md`](../ROADMAP.md).

## 0. Process rule (mandatory)
- **Every contribution updates `ROADMAP.md`:** task status and one Update log line. A PR without it fails `roadmap-check`. Details: [`../AGENTS.md`](../AGENTS.md) §1.
- Design changes: ADR first, then update these docs and `ROADMAP.md` in the same PR.

## 1. What it is
- Accountable AI-agent purchases on Elysium (EVM, chain id 99901): condition frozen → pay (Permit2 signature) → deliver (signed receipt) → verify → settle / refund / release → receipt.
- One repo: Solidity contracts in `contracts/`, TypeScript packages, the facilitator and the verifier.

## 2. Modes [§2]
- **Exact-refund** (`pact-exact`): `payWithPermit2` pays the seller and records the payment. DENY → the seller's `AeacusRefundVault.refund`. **Seller-cooperative; never call it guaranteed.**
- **Escrow** (`pact`): `openWithPermit2` locks the cap. ALLOW → seller settles `actual`, rest back. DENY / silence / deadline → buyer. Guaranteed both ways.
- **Metered** = escrow + `meterKey` + `unitPrice`; signed usage vouchers; **no verdict**.

## 3. Non-negotiable rules [§4.5]
- **No admin path to funds.** The admin can only `setVerifier` (new pacts only; the verifier is snapshotted per pact) and transfer admin (two-step).
- One transition = one tx = one event. Exactly one terminal state (`Settled` | `Released`).
- `paidToSeller + returnedToBuyer == cap`.
- **One verdict per pact.** A second `recordVerdict` must fail.
- **Two deadlines:** `verdictDeadline` (recordVerdict), `settleDeadline` (settle / closeMeter), both unix seconds, `settleDeadline ≤ now + maxPactDuration`.
- `release` (permissionless) when: Denied · or silence=Refund ∧ Funded ∧ not metered ∧ past verdict deadline · or (Funded ∨ Allowed) ∧ past settle deadline. It only ever pays the buyer.
- Only `token` (USDC, 6 decimals) is accepted; buyer ≠ seller; pact ids cannot be reused.
- A payout that fails is deferred to `owed` and claimable; it never blocks the other party.
- **The buyer submits evidence.** The seller signs an EIP-712 delivery receipt over the exact body with the key it published in `AeacusSellerRegistry`.
- **Agents never need gas.** Every buyer action is a signature; the facilitator pays HYPE.
- Nothing that moves money has a default. Mainnet needs `AEACUS_CONFIRM_REAL_FUNDS=true`.

## 4. Hashing [§4.3] — identical in Solidity and TS, checked by `packages/testing/test/parity.test.ts`
- `conditionHash = sha256(canonical JSON)`; `nonce = uint64(sha256(idempotencyKey)[0..8])`.
- `pactId = keccak256(abi.encode(chainId, pactContract, buyer, seller, nonce, conditionHash))`.
- EIP-712 domain `{name: "Aeacus", version: "1", chainId, verifyingContract: AeacusPact}`. Types: `VerdictAttestation`, `UsageVoucher`, `Delivery`, `SettleAuthorization`, `CloseMeterAuthorization`; Permit2 witnesses `OpenParams` / `PayParams`.
- Receipt leaf `sha256("aeacus-receipt-v1" ‖ pactId ‖ uint32 transition ‖ uint256 toSeller ‖ uint256 toBuyer ‖ envelopeHash|0 ‖ uint64 timestamp)`; one per terminal transition (paid, settled, released, refunded).
- Merkle: sorted-pair SHA-256 (`AeacusReceiptAnchor.computeRoot`; Accensa conformance vectors).

## 5. Facilitator [§6.4]
- `/verify`: scheme, network, asset, pact contract and chain match; `seller == payTo`; amount exact; condition hash matches; deadlines and silence match the terms; buyer ≠ seller; facilitator not a party; Permit2 signature valid with the exact terms as witness; pact id and Permit2 nonce unused; balance sufficient; simulation succeeds.
- `/settle` = submit `openWithPermit2` / `payWithPermit2`, then the seller delivers.
- `/pact/submit`: relayed `recordVerdict | settleBySig | closeMeterBySig | release` on the configured contract only, behind API keys and a rate limit.

## 6. Verifier [§6.5]
- Witness verdict-v1 envelope; escrow pacts also get one EIP-712 `VerdictAttestation`.
- **Terms from the chain (ADR-019):** reads the pact and the seller's registered delivery key before judging.
- Checks the delivery receipt first; the model reads into a structured output (pinned model, explicit effort, no sampling parameters); **rules decide**; model ID, effort and raw-output hash in the envelope. A model refusal = no verdict (silence policy applies).
- Non-delivery: DENY only when the seller's challenge endpoint answers `delivered: false` (ADR-020, ADR-025).

## 7. Interfaces [§8]
- 402: `accepts[].extra.aeacus`: version, mode, condition, deliveryKey, verifier, verifierUrl, pactContract, chainId, silence, deadlines (`verdictSeconds`, `settleSeconds`), refundWindowSeconds, meter.
- Headers: `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`, `X-Aeacus-Pact`, `X-Aeacus-Delivery`.
- MCP: `aeacus_find_sellers | buy | get_pact | dispute | get_certificate`. Metering runs in the SDK loop, not MCP.

## 8. Data [§7]
- Amounts: `uint256` base units on-chain and on the wire · decimal strings (≤ 6 decimals) in TS · convert only in `core/amounts.ts`.
- Addresses are `0x` EVM addresses, compared case-insensitively; hashes are 64 hex characters without `0x`.

## 9. Stack [§11]
- Solidity 0.8.28, OpenZeppelin 5.6, Hardhat 3, EVM `cancun`.
- Node 24, TS strict, pnpm, zod 4, viem 2, Hono, Express, `@x402/core` v2, MCP SDK, Postgres.

## 10. Security [§9]
- EIP-712 signatures bound to chain, contract, pact id and condition hash; verifier key snapshotted per pact.
- Startup fails if config is incomplete or disagrees with the chain; the deploy script preflights the chain and refuses an EOA admin on mainnet.
- Residual risks (documented): exact-refund refunds are seller-cooperative; the contracts are unaudited until ROADMAP E-11.
