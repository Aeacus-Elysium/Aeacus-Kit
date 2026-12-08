# ADR-025: Sellers answer non-delivery challenges from a delivery ledger, at an endpoint they publish

- **Status:** Proposed (2026-12-03)
- **Governs:** `packages/seller/src/challenge.ts`, `express.ts`, `hono.ts`, `pact.ts` · `services/verifier/src/non-delivery.ts`, `chain-terms.ts`, `server.ts` · PRD FR-V6
- **Related:** ADR-019 (delivery key from the seller registry), ADR-020 (non-delivery needs the seller), whose closing "future work" this is.

## Context

ADR-020 stopped the verifier from signing a non-delivery DENY on anyone's say-so: without a receipt
there is no verdict unless the pact's own seller answers a challenge. But no seller could answer one.
The middleware kept no record a challenge could be answered from, and nothing told the verifier where
a given seller would answer. So FR-V6 (no delivery, buyer refunded) only ever worked through the
silence policy at the verdict deadline.

Two ways this goes wrong if done carelessly:

- A seller that **forgets** (an in-memory record lost on restart, another instance served the pact)
  must not answer "not delivered". That would turn forgetting into a refund of something delivered.
- The verifier must not call a URL the **buyer** chose, or an address on its own network that a
  seller named.

## Decision

1. **The seller records only facts it is sure of, when they happen.** `pact()` and `pactHono()`
   write to a `DeliveryLedger`: the receipt it signed for a 2xx answer, or the status of a paid
   request it answered with anything else. A delivery is never overwritten by a later failure. A
   failed write is logged and leaves the pact unknown. The default ledger is in memory; production
   sellers pass a durable one (`deliveryLedger` in `SellerConfig`).
2. **The endpoint** (`challengeHandler` / `challengeHandlerHono`, mounted at any POST route) answers:
   `200 {pactId, deliveryReceipt}` for a delivered pact; `200 {pactId, delivered: false, status}` for a
   paid request it failed; `404` for a pact it has no record of; `503` when the ledger can't be read;
   `400` for a malformed challenge.
3. **The verifier treats only an explicit admission as one.** `deny` needs `2xx` and
   `delivered: false`, with a `pactId` (when given) matching the challenged pact. `{}`, `null`, a
   redirect, a 404, a 5xx, a timeout or an unreadable body are all "unanswered": no verdict. This
   tightens ADR-020, where any `2xx` without a receipt counted.
4. **The endpoint comes from the seller registry.** The verifier reads
   `AeacusSellerRegistry.challengeUrlOf` for the pact's on-chain seller (set by the seller itself with
   `setChallengeUrl`), after the terms were checked
   against the chain (ADR-019). It accepts only `https`, no credentials, a dotted host name, not
   `localhost`, `.local`, `.internal` or a bare IP address, and it follows no redirects. A failed read
   means no endpoint.
5. A returned receipt goes through the same checks as one the buyer brings: signed by the pact's own
   delivery key, over the hash of an evidence item.

## Consequences

- A seller that publishes the URL and keeps a durable ledger gets FR-V6 back safely: a failed paid
  request is refunded as soon as the buyer asks, not at the verdict deadline.
- A seller with the in-memory default loses its record on restart; challenges for those pacts get
  `404`, so no verdict, and the silence policy applies as before. Nothing wrong is ever signed.
- A seller that lies "delivered: false" about a pact it delivered only refunds itself.
- A seller that lies "delivered" must produce a receipt signed by its delivery key over evidence the
  buyer holds, which it cannot do for a body it never sent.
- Known limit: a public host name can still resolve to a private address. The verifier sends one
  fixed JSON POST there and reads only this protocol's answer, so the exposure is a blind POST.
  Address pinning is follow-up work.
- The registry caps the challenge URL's length (`MAX_URL_LENGTH`).
