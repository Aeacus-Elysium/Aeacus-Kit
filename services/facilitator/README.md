# @aeacus/facilitator

The x402 facilitator for Aeacus on Elysium. It verifies and settles buyers' payments: `openWithPermit2` for
escrow and `payWithPermit2` for exact-refund, both through Permit2. It also relays pact calls (`recordVerdict`,
`settleBySig`, `closeMeterBySig`, `release`) and pays the gas for all of them in HYPE.

It holds no funds of its own and is never a party to a pact. Every call it relays is checked again on-chain.

## Run it

```bash
pnpm build
node --env-file=.env services/facilitator/dist/main.js
# or: docker build -f services/facilitator/Dockerfile -t aeacus-facilitator . && docker run --env-file .env aeacus-facilitator
```

| Variable | Required | Meaning |
| --- | --- | --- |
| `AEACUS_NETWORK` | yes | `elysium`, `elysium-testnet` or `local` |
| `AEACUS_CONFIRM_REAL_FUNDS` | on `elysium` | must be `true` |
| `ELYSIUM_RPC_URL` | yes | the chain's JSON-RPC |
| `USDC_ADDRESS` | yes | the payment token; must be the pact contract's `token()` |
| `PACT_CONTRACT_ADDRESS` | yes | the `AeacusPact` deployment |
| `FACILITATOR_PRIVATE_KEY` | yes | the relayer; fund it with HYPE |
| `FACILITATOR_API_KEYS` | on `elysium` | comma-separated; callers send `Authorization: Bearer <key>` |
| `FACILITATOR_ALLOW_OPEN` | no | `true` to run without API keys on mainnet, deliberately |
| `FACILITATOR_SUBMITS_PER_MINUTE` | no | `/pact/submit` calls per caller per minute (default 120) |
| `FACILITATOR_DEADLINE_SLACK_SECONDS` | no | tolerated drift between signed and advertised deadlines (default 120) |
| `PERMIT2_ADDRESS` | no | default: the canonical `0x000000000022D473030F116dDEE9F6B43aC78BA3` |
| `FACILITATOR_PORT` / `PORT` | no | default 4020 |

## At startup it refuses to run when

- the configuration is incomplete. Every problem is listed at once.
- the RPC serves a different chain, or can't be reached.
- `PACT_CONTRACT_ADDRESS` has no code, or pays in a token other than `USDC_ADDRESS`.

It warns when the relayer holds no gas.

## Operating it

- **Watch `GET /health`.** It reports `relayerBalance` and returns `ok: false` when the relayer is empty.
  Alert well before that happens.
- Every transaction is capped at 600k gas. Each receipt is awaited for at most 120 s.
- A pact call that reverted on-chain is never relayed again (`409 reverted_before`), so a bad request can't
  make the relayer pay twice.
- The rate limit is per caller (API key, or "open") and counts only well-formed requests.

API: [docs/facilitator-api.md](../../docs/facilitator-api.md). Hardening:
[docs/facilitator-hardening.md](../../docs/facilitator-hardening.md).
