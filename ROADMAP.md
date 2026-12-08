# Aeacus-Kit — Roadmap

> **⚠ Every contribution updates this file:** task status and one Update log line. CI
> (`roadmap-check`) fails PRs that don't. Rules: [`AGENTS.md`](AGENTS.md) §1.

| | |
|---|---|
| Last updated | 2026-12-07 |

Legend: `[ ]` todo · `[~]` in progress · `[x]` done · `[-]` dropped (ADR) · size `T`/`M`/`H`.

## Phase E1 — Elysium port (0.3.0)

- [x] **E-01** Solidity contracts: `AeacusPact` (escrow, exact-refund pay, metered sessions, EIP-712 verdicts, two deadlines, verifier snapshot per pact), `AeacusRefundVault`, `AeacusSellerRegistry`, `AeacusReceiptAnchor`; Hardhat tests — H (2026-12-07)
- [x] **E-02** `@aeacus/contracts-client`: ABIs exported from the build, typed reads and calls, `pnpm contracts:check` keeps them in step — M (2026-12-07)
- [x] **E-03** `@aeacus/core`: EVM schemas, keccak/EIP-712 hashing, 6-decimal amounts, `eip155` network config with a real-funds gate — M (2026-12-07)
- [x] **E-04** `services/facilitator`: x402 v2 `pact` and `pact-exact` schemes over Permit2, `/pact/submit` relay, gas paid by the relayer — H (2026-12-07)
- [x] **E-05** Seller middleware, agent SDK, MCP, CLI, ai-tools, adapters and `create-aeacus-seller` on viem; EIP-712 delivery receipts checked against the seller registry — H (2026-12-07)
- [x] **E-06** Verifier: EIP-712 attestations, terms read from the chain (ADR-019), receipts checked against the registry — M (2026-12-07)
- [x] **E-07** `@aeacus/testing`: an in-process EVM with the real contracts, facilitator and verifier; `pnpm devnet` — M (2026-12-07)
- [x] **E-08** `pnpm e2e:devnet`: every scenario with every service as its own process; `pnpm e2e:elysium` for a live deployment — M (2026-12-07)
- [x] **E-09** Deploy script with preflight (chain id, Cancun opcodes, Permit2, USDC decimals, gas, EOA-admin refusal on mainnet) and read-back verification — M (2026-12-07)
- [x] **E-10** Code, fixtures, vendored SDKs and docs of the previous chain removed — M (2026-12-07)

## Phase E2 — Production

- [ ] **E-11** External audit of `contracts/src` and the facilitator's payment checks — H · Done when: report published, findings fixed or accepted in an ADR
- [ ] **E-12** Deploy to Elysium testnet (99801) and run `pnpm e2e:elysium` nightly — M
- [ ] **E-13** Deploy to Elysium mainnet (99901) with a multisig admin ([deploy/README.md](deploy/README.md)) — M · E-11
- [ ] **E-14** Hosted facilitator and verifier on Elysium, with monitoring of relayer HYPE balance — M · E-12
- [ ] **E-15** Publish the packages to npm with provenance (`release.yml`) — M
- [ ] **E-17** Verifier key in a KMS (envelope and attestation signing through a remote secp256k1 signer) — M
- [ ] **E-18** Verifier request authentication: only the pact's buyer or seller may ask for its verdict (today anyone who knows the terms can, first come first served) — M
- [ ] **E-19** Facilitator nonce management: release the send queue once a transaction is sent, with gas-price bumps, instead of waiting for each receipt — M
- [ ] **E-16** Receipt anchoring service: batch delivery receipts into `AeacusReceiptAnchor` and serve certificates — H

## Update log

| Date | PR | Tasks | Summary |
|---|---|---|---|
| 2026-12-07 | — | E-01…E-10 → `[x]` | Ported the kit to Elysium (EVM, chain 99901): new Solidity contracts, Permit2 payments with a gas-paying facilitator, EIP-712 signatures throughout, a real local chain for every test, devnet e2e, deploy script. The previous chain's code, fixtures and docs removed. Version 0.3.0. |
