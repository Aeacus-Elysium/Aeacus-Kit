# AGENTS.md — instructions for AI agents and contributors

These rules apply to every change in Aeacus-Kit.

## 1. Update `ROADMAP.md` in every contribution (mandatory)

**Every contribution must update `ROADMAP.md`. No exceptions:** code, tests, docs, CI, config,
dependency bumps, refactors. Before you finish any change:

1. Set the status of each task you touched (`[ ]` → `[~]` → `[x]`, adding `(#PR, YYYY-MM-DD)` when done).
2. If no task matches your change, add one in the right phase with the next free ID.
3. Update "Last updated".
4. Append one line to the Update log (date, PR, task IDs, summary).

A PR without a `ROADMAP.md` change fails the `roadmap-check` CI job.

## 2. Read before you build

1. `docs/ARCHITECTURE_ESSENTIALS.md`: the rules you must not break. Read it first, every time.
2. `ROADMAP.md`: the task you are working on and its dependencies.
3. `docs/ARCHITECTURE.md`: only the sections the essentials point you to.
4. `docs/project_structure.md`: where files go.

## 3. Hard rules (summary of ARCHITECTURE_ESSENTIALS)

- No admin path to pact funds. The admin can rotate the verifier and transfer admin, nothing else.
- Two modes only: exact-refund (`pact-exact`, seller-cooperative) and escrow (`pact`).
- Two deadlines (verdict, settle); never a single expiry. No verdict by the deadline is a full refund.
- One verdict per pact and milestone. The buyer submits evidence; sellers sign EIP-712 delivery receipts.
- Hashing only in `packages/core/src/hashing.ts`, and it must match the contracts byte for byte
  (tested in `packages/core/test` and `contracts/test`).
- Amounts: `uint256` base units on-chain (USDC has 6 decimals), decimal strings in TS; convert only in
  `packages/core/src/amounts.ts` (`toUnits`, `fromUnits`).
- Agents never need gas: payments are Permit2 signatures the facilitator submits.
- Every signature is EIP-712 with the chain id and the verifying contract in the domain.
- Nothing that moves money has a default: no default payee, delivery key, verifier, token or contract.
  Mainnet (`AEACUS_NETWORK=elysium`) needs `AEACUS_CONFIRM_REAL_FUNDS=true`.

## 4. Design changes

Any change to behaviour described in the design docs needs an ADR in `docs/adr/` **before** the code,
and the same PR updates the affected docs and `ROADMAP.md`.

## 5. Core-team-only paths

Do not let outside contributors change without core review: `contracts/`,
`packages/core/src/hashing.ts`, `packages/core/src/signing.ts`, `packages/seller/src/delivery.ts`,
`services/verifier/src/sign.ts`, `services/verifier/src/pipeline.ts`, `services/facilitator/`, `vendor/`.

## 6. Pull request checklist

- [ ] `ROADMAP.md` updated (task status, Update log line)
- [ ] Tests added or updated; `pnpm test`, `pnpm contracts:test` and `pnpm e2e:devnet` green
- [ ] Docs/ADR updated if behaviour changed
- [ ] Conventional commit messages
- [ ] `NOTICE` updated if third-party code or ideas were added
- [ ] PR Malware & Supply-Chain Guard checks pass

## 7. PR malware and supply-chain policy

Every pull request is scanned by `.github/workflows/pr-malware-guard.yml`. PRs containing any of the
following are rejected:

1. **Trojan Source and obfuscated Unicode**: bidirectional overrides (`‪`–`‮`,
   `⁦`–`⁩`), zero-width characters (`​`–`‍`, `⁠`) and embedded byte-order
   marks (`﻿`) in source files.
2. **Shell and exfiltration payloads**: pipe-to-shell (`curl | sh`), reverse shells (`/dev/tcp/`,
   `nc -e`, `socat`), evaluation of encoded payloads (`eval(Buffer.from(...))`, `new Function(...)`).
3. **Unapproved binaries**: compiled executables or unvetted blobs.
4. **CI/CD tampering**: fork PRs that modify `.github/workflows/` or deployment configs need explicit
   maintainer review.
5. **Dependency supply chain**: the lockfile is frozen (`pnpm --frozen-lockfile`); no `git://` or
   `http://` dependencies.
