# Demo seller

A seller anyone can buy from, so you can watch one pact happen end to end without writing code. It sells a
one-line fortune for 0.01 USDC in exact-refund mode.

```bash
aeacus demo --seller https://your-demo-seller.example --dry-run   # show the terms, pay nothing
aeacus demo --seller https://your-demo-seller.example             # buy once (AGENT_PRIVATE_KEY holds USDC)
```

Everything it uses is the real thing:

- `POST /fortune` is behind the pact paywall. It answers `402` with the x402 terms, and serves only after the facilitator has verified and settled the payment.
- The answer carries an EIP-712 `X-Aeacus-Delivery` receipt, signed over the exact body.
- The condition is `json.schema`, which the verifier judges without a model.
- `POST /aeacus/challenge` answers non-delivery challenges (ADR-025).
- `GET /` describes the seller (chain id, pact contract, delivery key) and the command to try it. `GET /health` answers `503` with the missing settings until it is configured.

## Running it

1. Publish the delivery key, and fund the refund float, from the seller's address:
   `aeacus seller-publish --challenge-url https://your-demo-seller.example/aeacus/challenge`, then
   `deposit` into `AeacusRefundVault` (the seller's startup checks refuse an empty float).
2. Set the variables below, then `PORT=4100 pnpm --filter @aeacus/demo-seller start`. It runs the seller's
   startup checks against the chain first and exits if any fails.

On Vercel, from this directory: `vercel link`, `pnpm run build:vercel`, `vercel deploy --prebuilt --prod`.

| Variable | What |
|---|---|
| `AEACUS_NETWORK`, `ELYSIUM_RPC_URL`, `USDC_ADDRESS`, `PACT_CONTRACT_ADDRESS` | The chain and deployment |
| `REFUND_VAULT_ADDRESS`, `SELLER_REGISTRY_ADDRESS` | The seller's refund vault and the registry its delivery key is in |
| `SELLER_ADDRESS` | The address paid |
| `SELLER_DELIVERY_KEY` | The secp256k1 key (0x + 64 hex) that signs delivery receipts |
| `VERIFIER_ADDRESS`, `VERIFIER_URL` | The verifier the pact contract trusts |
| `FACILITATOR_URL`, `FACILITATOR_API_KEY` | The facilitator that verifies and settles |

The delivery ledger is in memory, so a restart forgets which pacts it served. A challenge about a forgotten
pact answers `404`, which is no verdict, never a refund of something delivered.
