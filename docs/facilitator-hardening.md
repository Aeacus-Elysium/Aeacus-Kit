# Running the facilitator in production

What the code enforces, and what the operator must add.

## Enforced by the code

- **It only pays gas for valid work.** `/verify` and `/settle` check the buyer's Permit2 signature over the
  exact terms before submitting; `/pact/submit` simulates every call and refuses one that would revert.
  A caller can make it spend gas only on transactions the contract accepts.
- **It is never a party.** Payments where the relayer is the buyer or the seller are refused.
- **One settlement per pact.** Pact ids and Permit2 nonces are checked unused; concurrent settles of one pact
  are refused (`settlement_in_progress`); transactions are sent one at a time from the relayer.
- **One contract.** It relays only to `PACT_CONTRACT_ADDRESS`, on the chain `ELYSIUM_RPC_URL` serves (checked
  at startup), and refuses mainnet without `AEACUS_CONFIRM_REAL_FUNDS=true`.
- **Rate limit** on `/pact/submit`: `FACILITATOR_SUBMITS_PER_MINUTE` (default 120) per process.
- **API keys:** with `FACILITATOR_API_KEYS` set, every `POST` needs one (compared in constant time).

## Operator checklist

1. Set `FACILITATOR_API_KEYS` and give a key to each seller and to the verifier. Without keys the
   facilitator is a public relayer: it still only pays for valid transactions, but anyone can use your gas.
2. Fund the relayer (`FACILITATOR_PRIVATE_KEY`) with HYPE only, never USDC, and alert when its balance runs
   low (its address is on `/health` and `/supported`).
3. Put a per-IP rate limit in front of it (reverse proxy or platform), since `/verify` reads the chain.
4. Run one instance per relayer key: the nonce ordering is per process.
5. Keep its logs: every failure is logged as JSON with the reason.
