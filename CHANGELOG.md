# Changelog — Aeacus-Kit

All notable changes to this project are documented here. Versioning follows SemVer; pre-1.0 minor
versions may contain breaking changes.

## [0.3.0] - 2026-12-07

**Breaking: the kit now targets Elysium, an EVM chain (chain id 99901), instead of its previous chain.**
Nothing from 0.2.0 is wire- or key-compatible.

- Contracts: new Solidity `AeacusPact`, `AeacusRefundVault`, `AeacusSellerRegistry` and
  `AeacusReceiptAnchor` (OpenZeppelin 5, EVM target `cancun`), with a deploy script that checks the chain,
  Permit2, USDC and the Cancun opcodes before spending, and reads every setting back afterwards.
- Payments: x402 v2 schemes `pact` (escrow) and `pact-exact` (exact-refund) over Permit2 signatures. Agents
  need no gas; the new `services/facilitator` submits and pays for every transaction.
- Signatures: EIP-712 for verdict attestations, delivery receipts, usage vouchers and settle-by-signature.
  Keys are secp256k1; addresses are `0x` addresses. Seller delivery keys are published in
  `AeacusSellerRegistry`, and the verifier checks receipts against it.
- Amounts use 6 decimals (`toUnits` / `fromUnits` replace the 7-decimal helpers).
- Config: `AEACUS_NETWORK` (`elysium`, `elysium-testnet`, `local`), `ELYSIUM_RPC_URL`, `USDC_ADDRESS`,
  `PACT_CONTRACT_ADDRESS`, `REFUND_VAULT_ADDRESS`, `SELLER_REGISTRY_ADDRESS`, `RECEIPT_ANCHOR_ADDRESS`;
  mainnet requires `AEACUS_CONFIRM_REAL_FUNDS=true`.
- Seller: `runStartupChecks()` also refuses an empty refund float and a delivery key that differs from the
  registry's. `resolveSellerConfig` accepts an already-resolved config.
- Agent: `readOffer()`; `topUp` checks the funder's USDC and gas first.
- MCP and ai-tools: `buy` takes `maxPrice` and an optional expected `seller`; `get_pact` includes what was
  bought here.
- CLI: `aeacus demo` requires `--seller` and refuses another chain or pact contract; `aeacus canary` reports
  to `CANARY_REPORT_URL`.
- `@aeacus/testing` runs a real EVM with the contracts in-process; `pnpm devnet` and `pnpm e2e:devnet`
  run every scenario with each service as its own process.
- Fixes from pre-release persona testing (contracts, ops, seller, buyer, adversary):
  - `AeacusPact.claim()` pays only the caller, so a blocklisted account can't route funds around the token's
    blocklist. Pacts need at least `MIN_VERDICT_WINDOW` (15 s) before their verdict deadline and can't name the
    contract as seller. Escrow payments expire within half the verdict window, and the facilitator enforces it.
  - The verifier refuses (signs nothing) when a receipt or evidence doesn't check out, or a dispute comes
    after the refund window. Before, it signed a DENY, so a buyer could keep a good delivery and take the escrow
    back. At most three disputes per pact.
  - The verifier records escrow verdicts on-chain itself and releases a DENY. Sellers settle every ALLOW
    with `watchAndSettle`.
  - Exact-refund DENYs are refunded: the seller advertises `refundUrl` in its 402, serves
    `refundClaimHandler`, and the agent posts the signed envelope there. `pact()` refuses an exact-refund
    route with no vault. Startup checks compare the vault's window with the routes'.
  - Facilitator:
    - Requires API keys on mainnet.
    - Rate limit per caller, counted after validation.
    - 600k gas cap and receipt timeout. A reverted call is not relayed twice.
    - Startup checks the contract code and token. `/health` reports the relayer balance.
    - `pnpm start` runs `dist`, and an empty `FACILITATOR_PORT` no longer hides `PORT`.
    - Has its own Dockerfile and README.
  - Verifier:
    - Requires `LLM_BASE_URL` for non-OpenAI providers and `AEACUS_CONFIRM_REAL_FUNDS` on mainnet.
    - `VERIFIER_RETIRED=true` finishes pre-rotation pacts.
    - Startup errors are one line.
    - The image runs as a non-root user.
  - Agent and MCP: `agent.release()`, plus `aeacus_await` and `aeacus_release` tools. `await` requires evidence
    and falls back to `network.facilitatorUrl`.
  - Seller template:
    - Serves `/aeacus/challenge` and, for exact-refund, `/aeacus/refund`.
    - `npm run publish-keys`, and a `tsconfig`.
  - CLI: `aeacus seller-publish`.
  - `release-tarballs.yml` attaches the packages to each `v*` release.
  - Deploy: pins Elysium's USDC and Permit2 on mainnet.
- Removed: the previous chain's SDK, bindings, fixtures, the vendored `@accensa/sdk`, the HashiCorp Vault
  signer (Vault Transit has no secp256k1 keys), and the Studio integration.

## Earlier

0.2.0 and before were releases of the upstream project this kit is forked from (see `NOTICE`), for a
different chain.
