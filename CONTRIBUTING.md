# Contributing to Aeacus-Kit

Thanks for helping build Aeacus.

## The one rule you can't skip: update `ROADMAP.md`

**Every contribution updates `ROADMAP.md`**: code, tests, docs, CI, config, dependency bumps. In the
same PR, set the status of the tasks you touched (`[ ]` → `[~]` → `[x]`, adding `(#PR, YYYY-MM-DD)`
when done), add a task if none matches, and append one line to the Update log. The `roadmap-check` CI
job fails any PR that doesn't modify `ROADMAP.md`. Full rules: [`AGENTS.md`](AGENTS.md).

## Before you start

- Read [`docs/ARCHITECTURE_ESSENTIALS.md`](docs/ARCHITECTURE_ESSENTIALS.md).
- Issues labelled `core-team-only` (contracts, hashing, signing, the facilitator's payment checks) are
  not open to outside contributors.

## Setup

```bash
nvm use            # Node 24
pnpm install
pnpm typecheck && pnpm build
pnpm contracts:test
pnpm test
pnpm e2e:devnet    # every scenario on a local chain, services as separate processes
```

## Branch protection and reviews

`main` is protected: changes land through pull requests with one approving review, and the CI checks
must pass. Core-team paths (CODEOWNERS) need a review from `@Aeacus/core`.

## Dependabot pull requests

Dependabot groups its updates: one PR a week for every minor and patch bump, one for every GitHub
Action, and a separate PR for each major version. These PRs fail `roadmap-check` like any other PR; a
maintainer adds the Update log line before merging.

## Pull requests

- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Tests for every behaviour change; CI must be green.
- Behaviour changes need an ADR in `docs/adr/` first.
- A contract change needs a test in `contracts/test/` and `pnpm contracts:check` must pass, so the ABIs
  in `@aeacus/contracts-client` stay in step with the Solidity.
