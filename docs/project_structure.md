# Aeacus-Kit — Project structure

| | |
|---|---|
| Status | v0.3 — 2026-12-07, Elysium |
| Companion docs | [`PRD.md`](PRD.md) · [`ARCHITECTURE.md`](ARCHITECTURE.md) · [`ARCHITECTURE_ESSENTIALS.md`](ARCHITECTURE_ESSENTIALS.md) · [`../ROADMAP.md`](../ROADMAP.md) |

One pnpm workspace holds everything: the Solidity contracts, the TypeScript packages, the services, the
examples and the end-to-end suites.

```
Aeacus-Kit/
├── contracts/                        Solidity (Hardhat 3, OpenZeppelin 5.6, EVM cancun)
│   ├── src/
│   │   ├── AeacusPact.sol            escrow, exact payments, verdicts, metering, deadlines
│   │   ├── AeacusRefundVault.sol     per-seller refund floats for exact-refund pacts
│   │   ├── AeacusSellerRegistry.sol  delivery keys and challenge URLs, set by each seller
│   │   ├── AeacusReceiptAnchor.sol   Merkle roots of receipt leaves
│   │   ├── interfaces/IPermit2.sol
│   │   └── mocks/MockUSDC.sol        6-decimal token for local chains and tests
│   ├── test/                         AeacusPact.t.sol, Periphery.t.sol, Base.t.sol
│   ├── fixtures/permit2.runtime.hex  canonical Permit2 bytecode, etched on local chains
│   ├── scripts/
│   │   ├── deploy.ts                 preflight, deploy, read back, write deployments/<network>-<chainId>.json
│   │   └── export-artifacts.mjs      ABIs → packages/contracts-client/src/generated.ts (--check in CI)
│   └── hardhat.config.ts
├── packages/
│   ├── core/                         schemas, amounts (6 decimals), hashing + EIP-712, signing, Merkle, network config
│   ├── contracts-client/             generated ABIs, typed reads, /pact/submit client
│   ├── adapters/                     discovery-bazaar, reputation-identity, gate-manual, wallet-keypair, verifier-witness
│   ├── agent/                        readOffer, buy, await, pact, dispute, certificate, meter loop, accounts
│   ├── seller/                       pact() / pactHono(), paywall, delivery receipts, hooks, challenge, KMS, startup checks
│   ├── mcp/                          MCP server and the five buyer tools
│   ├── ai-tools/                     the same tools for the Vercel AI SDK, LangChain.js, OpenAI Agents SDK
│   ├── cli/                          aeacus verify | envelope | pact | agent-create | agent-topup | demo | canary
│   ├── create-aeacus-seller/         seller scaffolder and its template
│   └── testing/                      in-process EVM + contracts + facilitator + verifier; devnet CLI; parity tests
├── services/
│   ├── facilitator/                  x402 pact / pact-exact schemes, /pact/submit relay (Hono)
│   ├── verifier/                     verdict pipeline, rules, model adapter, signing, Postgres store, eval sets, Dockerfile
│   └── demo-seller/                  a small pact-protected seller for `aeacus demo` and the canary
├── examples/                         agent-node, seller-express, metered-minutes
├── e2e/
│   ├── src/                          scenarios and process helpers shared by both suites
│   ├── devnet/                       every scenario on a local chain, services as separate processes
│   └── elysium/                      the same against a live deployment (env-gated)
├── vendor/witness-core/              @witness/core, adapted to EVM addresses (UPSTREAM.md)
├── deploy/                           deployment runbook
├── deployments/                      written by the deploy script (one JSON per network and chain id)
├── scripts/                          pack-release.mjs, pr-malware-scan.py
├── docs/                             PRD, architecture, essentials, this file, ADRs, operations notes
└── .github/                          CI, CodeQL, Scorecard, malware guard, verifier eval, e2e-elysium, release
```

## Rules

| Topic | Rule |
|---|---|
| Amounts | `uint256` base units on-chain and on the wire · decimal strings (≤ 6 decimals) in TS, converted only in `packages/core/src/amounts.ts` |
| Hashing | Only `contracts/src/AeacusPact.sol` / `AeacusReceiptAnchor.sol` and `packages/core/src/hashing.ts`; `packages/testing/test/parity.test.ts` checks one against the other |
| ABIs | Never edited by hand: `pnpm contracts:build` regenerates `generated.ts`, `pnpm contracts:check` fails on drift |
| Config | Every service resolves its config once at startup and lists every problem; no defaults for anything that moves money |
| Tests | Against the real contracts on a real EVM (`@aeacus/testing`), not mocks of them |
| Licence | Apache-2.0 everywhere; `NOTICE` credits every source |
| Core-team-only | `contracts/`, `packages/core/src/hashing.ts`, `signing.ts`, `packages/seller/src/delivery.ts`, `services/verifier/src/sign.ts`, `pipeline.ts`, `services/facilitator/`, `vendor/` (CODEOWNERS) |

## Vendored and test data

| Path | What |
|---|---|
| `vendor/witness-core/` | `@witness/core`, adapted to EVM addresses and 6-decimal amounts; its own LICENSE and NOTICE |
| `packages/core/test/vectors/aeacus/` | Aeacus Merkle vectors |
| `packages/core/test/vectors/accensa/` | Accensa's Merkle conformance vectors (MIT), copied unchanged |
| `contracts/fixtures/permit2.runtime.hex` | Permit2's deployed bytecode, so local chains have Permit2 at its canonical address |
| `packages/cli/test/fixtures/` | A signed verdict envelope for the `envelope` command's tests |
