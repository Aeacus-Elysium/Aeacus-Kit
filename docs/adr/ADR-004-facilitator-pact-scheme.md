# ADR-004: Facilitator schemes `pact` and `pact-exact`, and `/pact/submit`

## Status

Accepted. Revised 2026-12-07 for Elysium (EVM); ARCHITECTURE §6.4.

## Context

A standard x402 payment moves tokens straight from the buyer to the seller. For an escrow pact the money
must instead be locked in `AeacusPact`, and for an exact-refund pact the payment must be recorded there so
a refund can be checked against it. Agents should not need the gas token, and post-funding calls
(`recordVerdict`, settles, `release`) need someone to submit them too.

## Decision

1. **Two schemes.** `pact` (escrow) and `pact-exact` (exact-refund). The buyer signs one Permit2
   `PermitWitnessTransferFrom` whose witness is the full `OpenParams` or `PayParams`; the facilitator
   submits `openWithPermit2` or `payWithPermit2`. A buyer without a Permit2 allowance may add an EIP-2612
   approval signature, which the facilitator submits first.
2. **`/verify` checks everything a buyer signed against the requirement:** scheme, network, asset, pact
   contract and chain id; `seller == payTo`, amount, condition hash, silence, deadlines, meter terms, and the
   contract's verifier; buyer ≠ seller; the facilitator is not a party; the signature, the pact id and the
   Permit2 nonce are valid and unused; the buyer can pay; the call simulates.
3. **`/settle` pays the gas** for the verified call and returns its transaction hash and the pact id, after
   checking the contract's event names the same pact.
4. **`POST /pact/submit`** relays exactly four calls on the configured contract: `recordVerdict`,
   `settleBySig`, `closeMeterBySig`, `release`. Each is simulated first; one that would revert is refused
   without spending gas. API keys and a rate limit apply.

## Consequences

- Agents pay with signatures only and never hold the gas token.
- Sellers and the verifier never need the gas token either, if they relay through `/pact/submit`.
- The facilitator holds no USDC and cannot change the terms: any change breaks the buyer's signature.
