# @aeacus/seller

Protect an HTTP endpoint with one middleware call: `pact()` for Express, `pactHono()` for Hono.
ARCHITECTURE §6.3; the two are compared in [docs/seller-express-hono-migration.md](../../docs/seller-express-hono-migration.md).

## Before you serve

1. Publish your delivery key from your seller address (the verifier rejects receipts signed by any other key):

   ```bash
   SELLER_PRIVATE_KEY=0x… SELLER_DELIVERY_KEY=0x… SELLER_REGISTRY_ADDRESS=0x… aeacus seller-publish \
     --challenge-url https://api.example.com/aeacus/challenge
   ```

2. Exact-refund routes: deposit a refund float into `AeacusRefundVault` for your address, and optionally name a
   refund-only key with `setRefundPolicy`.
3. Call `runStartupChecks()` at boot. It refuses to start when the RPC is on another chain, the pact contract
   trusts another verifier or pays in another token, the refund vault belongs to another pact contract or holds
   no float for you, or the registry publishes a different delivery key than `SELLER_DELIVERY_KEY`.

## When the facilitator fails

The paywall answers every facilitator failure itself; your handler never runs and nothing is served:

| What happened | Answer |
|---|---|
| The facilitator judged the payment invalid, or refused the settlement (4xx with a reason) | `402` with that reason |
| The facilitator refused *your* credentials (401/403): check `FACILITATOR_API_KEY` | `502 {"error":"payment_not_processed","charged":false}` |
| The facilitator could not be reached during verify | `502 {"error":"payment_not_processed","charged":false}` |
| The facilitator could not be reached during settle | `502 {"error":"settlement_unconfirmed","charged":"unknown"}`; the buyer can retry with the same payment, which settles at most once |

## Answering non-delivery challenges (ADR-025)

When a buyer asks for a verdict without a delivery receipt, the verifier asks you, at the URL you published
with `aeacus seller-publish --challenge-url`. `pact()` and `pactHono()` record each paid request's outcome;
mount the handler there:

```ts
import express from "express";
import { pact, challengeHandler } from "@aeacus/seller";

app.get("/translate", pact(route), handler);
app.post("/aeacus/challenge", express.json(), challengeHandler());
```

It answers `200` with your signed receipt for a pact you delivered, `200 {"delivered": false}` for a paid
request you answered with a failure, and `404` for a pact it has no record of. Only the second lets the
verifier sign a DENY; a `404` means no verdict, so a restart that loses the record can never refund something
you delivered.

The default delivery ledger is in memory and forgets on restart. Pass a durable one as `deliveryLedger` in the
seller config (`record` and `lookup`, sync or async). The verifier only calls `https` URLs on a public host
name and follows no redirects.

## Keys in a KMS

`resolveKmsSigner()` keeps the seller's key in any secp256k1-capable KMS or HSM behind an HTTP signer
(`KMS_ENDPOINT`, `KMS_KEY_ID`, `KMS_ADDRESS`, `KMS_TOKEN`). Every signature is checked to recover to the
configured address before it is used. `SELLER_PRIVATE_KEY` is for development only.
