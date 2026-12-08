# Seller middleware: Express and Hono

`pact()` (Express) and `pactHono()` (Hono) are the same paywall: both call `processPayment` in
`packages/seller/src/paywall.ts`, so they answer the same 402, verify and settle payments the same way, and
sign the same delivery receipts. Moving between them changes only the wiring.

| Feature | `pact()` | `pactHono()` |
|---|---|---|
| x402 v2 `402` with `accepts[].extra.aeacus` | ✅ | ✅ |
| Reads `PAYMENT-SIGNATURE`; answers `PAYMENT-RESPONSE` and `X-Aeacus-Pact` | ✅ | ✅ |
| EIP-712 `X-Aeacus-Delivery` over the exact body | ✅ | ✅ |
| Refuses a pact already served or terminal (`409`) | ✅ | ✅ |
| Records each paid request in the delivery ledger | ✅ | ✅ |
| Non-delivery challenge endpoint | `challengeHandler(ledger)` | `challengeHandlerHono(ledger)` |
| KMS-backed keys (`resolveKmsSigner`) | ✅ | ✅ |

Both take `(options, config?, facilitator?)`. `config` is either a partial `SellerConfig` (the rest comes
from the environment) or a config already resolved with `resolveSellerConfig()`.

## Express

```ts
import express from "express";
import { pact, challengeHandler, resolveSellerConfig, runStartupChecks } from "@aeacus/seller";

const config = resolveSellerConfig();       // AEACUS_NETWORK, SELLER_ADDRESS, SELLER_DELIVERY_KEY, …
await runStartupChecks({ config });         // refuses to start on a wrong chain, verifier, vault or key

const app = express();
app.get(
  "/translate",
  pact({
    mode: "escrow",
    price: "0.50",
    asset: "USDC",
    condition: (req) => ({ kind: "document.translation", lang: String(req.query.to ?? "pt"), minPages: 1 }),
    refundWindowSeconds: 86_400,
  }, config),
  (req, res) => res.send(translate(req)),
);
app.post("/aeacus/challenge", express.json(), challengeHandler(config.deliveryLedger));
```

## Hono

```ts
import { Hono } from "hono";
import { pactHono, challengeHandlerHono, resolveSellerConfig, runStartupChecks } from "@aeacus/seller";

const config = resolveSellerConfig();
await runStartupChecks({ config });

const app = new Hono();
app.get(
  "/translate",
  pactHono({
    mode: "exact-refund",
    price: "0.50",
    asset: "USDC",
    condition: (req) => ({ kind: "document.translation", lang: req.query("to") ?? "pt", minPages: 1 }),
    refundWindowSeconds: 86_400,
  }, config),
  (c) => c.text(translate(c)),
);
app.post("/aeacus/challenge", challengeHandlerHono(config.deliveryLedger));
```

Publish the challenge URL with `AeacusSellerRegistry.setChallengeUrl` so the verifier can ask it about
non-delivery (ADR-025), and use a durable `deliveryLedger` in production.

## Migrating

1. Replace `pact(` with `pactHono(` and `challengeHandler` with `challengeHandlerHono`.
2. In `condition`, read the request through Hono's `c.req` (`req.query("to")`) instead of Express's `req.query.to`.
3. Nothing else changes: the same environment, keys, facilitator and delivery ledger work for both.
