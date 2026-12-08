# Verifier operations and key policy (PRD §12 Q1)

## Who the verifier is

`AeacusPact` trusts **one** verifier address at a time (`verifier()`), and snapshots it into every pact at
open. A seller's terms must name that same address (`VERIFIER_ADDRESS`); the facilitator refuses a payment
whose terms name another, and the seller's startup checks refuse to start. There is no per-seller or
per-buyer verifier in this version.

## The key

- The verifier signs Witness envelopes and the EIP-712 `VerdictAttestation` the contract checks, with one
  secp256k1 key: `VERIFIER_PRIVATE_KEY`. Its address is the `verifier` passed to the deploy script.
- The key is read from the environment. Keep it in your platform's secret manager, never in a file or an
  image. A KMS-held verifier key is not implemented yet (ROADMAP E-17).
- The verifier needs no funds: its attestations are submitted through the facilitator's `/pact/submit`.

## Rotation and compromise

1. Generate a new key and deploy a verifier with it.
2. The `AeacusPact` admin (a multisig on mainnet) calls `setVerifier(newAddress)`.
3. Update `VERIFIER_ADDRESS` for sellers. Pacts opened before the change keep the old verifier until they
   end. Keep the old verifier running until its last pact's `verdictDeadline` has passed. To restart it after
   the rotation, set `VERIFIER_RETIRED=true`. Without that flag it refuses to start, because it is no longer
   the contract's verifier. It still judges only pacts whose on-chain verifier is its own key.

On compromise, rotate at once. An attacker holding the old key can only sign verdicts for pacts opened
before the rotation, and only until each one's `verdictDeadline`; short verdict windows (default 600 s)
are the mitigation. The admin cannot move or redirect funds in any case.

## Running it

- `NODE_ENV=production` requires a Postgres database (`VERIFIER_DATABASE_URL`), so envelopes survive restarts.
- `GET /health` reports the verifier's address, the store kind and verdict counters; alert on its 5xx rate.
- The model provider, model ID and effort are pinned in config and recorded in every envelope.
