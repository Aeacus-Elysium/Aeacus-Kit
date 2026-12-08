# Facilitator API (`services/facilitator`)

The facilitator verifies and settles x402 v2 payments for the `pact` (escrow) and `pact-exact`
(exact-refund) schemes, and relays pact calls. It pays the gas (HYPE) from its relayer key and is never a
party to a pact. ARCHITECTURE §6.4.

Every `POST` takes `Authorization: Bearer <key>` when `FACILITATOR_API_KEYS` is set. On Elysium mainnet the
facilitator refuses to start without keys unless `FACILITATOR_ALLOW_OPEN=true`. A missing or wrong key answers
`401`: `{"error":"unauthorized"}` on `/verify` and `/settle`, and `{"success":false,"errorReason":"unauthorized"}`
on `/pact/submit`.

Every transaction is sent with a 600k gas cap. Each receipt is awaited for at most 120 s. An escrow payment whose
Permit2 deadline is later than the middle of its verdict window is refused (`payment_outlives_verdict_window`).

## `GET /supported`

```json
{
  "kinds": [
    { "x402Version": 2, "scheme": "pact", "network": "eip155:99901", "extra": { "pactContract": "0x…", "permit2": "0x0000…8BA3" } },
    { "x402Version": 2, "scheme": "pact-exact", "network": "eip155:99901", "extra": { "pactContract": "0x…", "permit2": "0x0000…8BA3" } }
  ],
  "extensions": [],
  "signers": { "eip155:*": ["0xRELAYER…"] }
}
```

## `POST /verify`

Standard x402 v2 body: `{ x402Version, paymentPayload, paymentRequirements }`. The payload carries the
pact terms (`OpenParams` or `PayParams`) and the buyer's Permit2 signature, optionally with an EIP-2612
approval for a buyer that has not approved Permit2 yet.

Checks, in order: scheme, network, asset, pact contract and chain id; the terms match the requirement
(`payTo`, amount, condition hash, silence, deadlines, meter, verifier); buyer ≠ seller; the facilitator is
not a party; the Permit2 signature is the buyer's over exactly these terms and has not expired; the pact
id and the Permit2 nonce are unused; the buyer's balance covers the amount; the call simulates.

```json
{ "isValid": true, "payer": "0xBUYER…" }
{ "isValid": false, "invalidReason": "condition_hash_mismatch", "payer": "0xBUYER…" }
```

## `POST /settle`

Same body. Re-runs every check, submits `openWithPermit2` (escrow) or `payWithPermit2` (exact-refund),
waits for it, and checks the contract's event names the same pact. One settlement per pact at a time.

```json
{
  "success": true,
  "transaction": "0x…",
  "network": "eip155:99901",
  "payer": "0xBUYER…",
  "extensions": { "aeacus": { "pactId": "64 hex", "timestamp": 1765000000, "blockNumber": "123" } }
}
```

## `POST /pact/submit`

Relays one call on the configured pact contract. Each call is simulated first, so a call that would
revert is refused without spending gas. A call that still reverted on-chain is never relayed again
(`409 reverted_before`). Rate-limited per caller (API key, or "open") by `FACILITATOR_SUBMITS_PER_MINUTE`
(default 120). Only well-formed requests count against the limit (`429 rate_limited`).

```json
{ "network": "eip155:99901", "function": "recordVerdict", "pactId": "64 hex", "attestation": { … }, "signature": "0x…" }
{ "network": "eip155:99901", "function": "settleBySig", "pactId": "64 hex", "actual": "750000", "deadline": 1765000600, "signature": "0x…" }
{ "network": "eip155:99901", "function": "closeMeterBySig", "pactId": "64 hex", "units": 12, "voucherSignature": "0x…", "deadline": 1765000600, "signature": "0x…" }
{ "network": "eip155:99901", "function": "release", "pactId": "64 hex" }
```

```json
{ "success": true, "transaction": "0x…", "function": "settleBySig" }
{ "success": false, "errorReason": "reverted: NotReleasable" }
```

## `GET /health`

`{ "ok": true, "network": "eip155:99901", "pactContract": "0x…", "relayer": "0x…", "relayerBalance": "1.25" }`.
`ok` is `false` when the relayer holds no gas token or the balance can't be read. Alert on it, and on
`relayerBalance` running low.
