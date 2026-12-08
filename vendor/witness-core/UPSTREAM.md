# Vendored @witness/core (EVM fork)

| | |
|---|---|
| Upstream | https://github.com/fabian416/witness, `packages/core` |
| Base commit | `1f9a8e218244a3a97858378e85d4f63eb4912ca5` (2026-10-26) |
| License | Apache-2.0 (`LICENSE`, copied unchanged) |
| Vendored | `src/` and `test/`, **modified for EVM** (see below) |
| Why | Aeacus's verdict envelopes are Witness verdict-v1 envelopes. Upstream marks the package `private`, so it is not on npm. |

## Changes from upstream

Upstream targets Stellar. Aeacus runs on Elysium (an EVM chain), so this copy is a fork:

- Envelope signatures are secp256k1 EIP-191 personal-message signatures over the same
  `conditional-release-verdict-v1:` + canonical-hash text, instead of ed25519 over raw bytes.
  `verifier` is a 0x EVM address and `signature` is 65 bytes hex (r ‖ s ‖ v, low-s enforced).
  `envelopeDigest` / `prepareEnvelope` let a remote signer (KMS) sign the envelope.
- `StellarAddress` is replaced by `Address` (0x, 20 bytes) and `sameAddress` (case-insensitive).
- Assets are `{ code, chainId, token }` instead of `{ code, issuer }`.
- Amounts use 6 decimals (USDC) with `toUnits` / `fromUnits` instead of 7-decimal stroops.
- Tests are ported to the above; the verdict logic (`criteria`, `deterministic`, `lifecycle`,
  `dispute`, `underwriter`, `canonical`, `anchor`) is otherwise upstream's.

Envelopes signed by this fork do not verify with upstream Witness and vice versa. When pulling
upstream changes, re-apply the changes above and run `pnpm test`. Aeacus-specific code belongs in
`@aeacus/*`.
