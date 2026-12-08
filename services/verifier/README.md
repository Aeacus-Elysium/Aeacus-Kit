# Verifier service

Witness-compatible verifier: delivery receipt → evidence hash → model reads → **rules decide**
→ signed verdict-v1 envelope (+ one attestation per pact for escrow). ARCHITECTURE §6.5.

## Deploying it

Generate the verifier key first: its address is the `VERIFIER_ADDRESS` passed to the contracts' deploy
script, so the pact contract trusts it. Key handling and rotation: [docs/verifier-ops-and-keys.md](../../docs/verifier-ops-and-keys.md).

Environment (the process refuses to start, listing every problem, if any required one is missing; it never
invents a reading):

- `VERIFIER_PRIVATE_KEY`: the verifier's secp256k1 key (0x + 64 hex). It signs envelopes and attestations and needs no funds.
- `VERIFIER_PROVIDER`, `VERIFIER_MODEL`, `VERIFIER_EFFORT`: the pinned provider, model and effort. There is no default model.
- `VERIFIER_LLM_API_KEY`, and `LLM_BASE_URL` if the provider isn't the adapter's default. The adapter speaks the OpenAI-compatible `chat/completions` API.
- `AEACUS_NETWORK`, `ELYSIUM_RPC_URL`, `PACT_CONTRACT_ADDRESS`: the deployment whose pacts it judges. It checks at startup that the RPC serves that chain, and every request against that contract. `SELLER_REGISTRY_ADDRESS` for registered delivery keys and challenge URLs; `REFUND_VAULT_ADDRESS` optional.
- `FACILITATOR_URL` (and `FACILITATOR_API_KEY`): where escrow attestations are submitted with `recordVerdict`.
- `EVIDENCE_BUCKET_URL`: an https prefix the verifier can read. Evidence URIs must resolve under it; anything else is refused before any fetch.
- `VERIFIER_DATABASE_URL` (or `DATABASE_URL`): Postgres for verdict envelopes. `NODE_ENV=production` refuses to start without it.
- `VERIFIER_PUBLIC_URL`: where envelope links point (on Vercel, the production domain by default).
- `NON_DELIVERY_TIMEOUT_SEC` (default 300), `VERIFIER_PORT` or the host's `PORT`.

As a container, with the [`Dockerfile`](Dockerfile):

```bash
docker build -f services/verifier/Dockerfile -t aeacus-verifier .
docker run -p 10000:10000 --env-file verifier.env aeacus-verifier
curl http://localhost:10000/health
# {"ok":true,"verifier":"0x…","store":"postgres","verdictRequests":0,"verdictFailures":0}
```

On Vercel, from this directory: `vercel link`, then `pnpm run build:vercel` and
`vercel deploy --prebuilt --prod`, with the same variables as Production environment variables. Until the
configuration is complete, every request answers `503` with the names of the missing settings.

Check that `GET /health` returns the expected `verifier` address and `"store":"postgres"`.

### It judges the pact on the chain, not the terms it is sent

Before reading any evidence, `POST /v1/verdicts` checks the request's terms against sources a caller
can't edit ([ADR-019](../../docs/adr/ADR-019-verdict-terms-from-chain.md)):

- `conditionHash` is the hash of `condition`, and `pactId` is derived from the buyer, seller, nonce
  and that hash.
- `getPact` on `AeacusPact` returns a pact with the same buyer, seller, cap and condition hash; for an
  escrow delivery verdict, still waiting for its verdict.
- The delivery key is the seller address itself, or the key the seller published in
  `AeacusSellerRegistry` (`aeacus seller-publish`).

Terms that fail get `422 {"error":"terms_mismatch","problems":[…]}` and nothing is signed. If the
chain can't be read, the answer is `503 {"error":"chain_unavailable"}`.

### No delivery receipt means no verdict, unless the seller says so

A request without `deliveryReceipt` gets `202 {"verdict":null,"reason":"no_delivery_receipt"}`
([ADR-020](../../docs/adr/ADR-020-non-delivery-needs-the-seller.md)). The verifier signs a
non-delivery DENY only when the pact's own seller, at the challenge URL it publishes in
`AeacusSellerRegistry`, answers `2xx {"delivered": false}` for that pact
([ADR-025](../../docs/adr/ADR-025-seller-challenge-endpoint.md)). An unreachable or slow seller, a
404, a redirect or an answer that says neither is no answer. There is no
`SELLER_WEBHOOK_URL`: one URL for every seller challenged the wrong party. An escrow pact without a
verdict falls to its silence policy at the verdict deadline (refund by default).

Endpoints: `GET /health`, `GET /v1/envelopes/:sha256`, `POST /v1/verdicts`.

`GET /health` also reports `verdictRequests` (verdicts this process was asked to decide) and
`verdictFailures` (of those, the ones that ended in a 5xx). A 400 is the caller's mistake and a
409 says "already decided", so neither is counted. Alert on the ratio.

Envelopes are stored in Postgres (`verifier_envelopes`, one row per pact and milestone), so a
restart or redeploy keeps them and their links keep resolving. Without a database (local runs
only) they're kept in memory.

### Conditions that need no model

Three condition kinds are decided from the delivered body alone, with no model call, so they cost
nothing to judge and give the same answer every time (ROADMAP V-16, `src/rules/model-free.ts`):

| Kind | Condition | ALLOW when |
|---|---|---|
| `file.sha256` | `{ "kind": "file.sha256", "sha256": "<64 hex>" }` | The delivered body hashes to `sha256`. Judged from the signed receipt alone. |
| `json.schema` | `{ "kind": "json.schema", "schema": { … }, "maxBytes"?: n }` | The body is UTF-8 JSON matching `schema`. |
| `http.ok` | `{ "kind": "http.ok", "minBytes"?: n, "maxBytes"?: n }` | The seller answered with success, and the body is within the size bounds (at least 1 byte by default). |

They claim no more than the delivery receipt proves. The receipt signs the sha256 of the exact body, and
the seller middleware signs one only for a 2xx answer, so `http.ok` means "answered with success", never a
particular status code. `json.schema` supports `type`, `enum`, `const`, `properties`, `required`,
`additionalProperties` (boolean), `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`
and `maximum`; a schema using any other keyword is refused when the pact is judged, so a seller never
believes a constraint is enforced when it is not. `pattern` is left out on purpose: a seller-chosen
regular expression could hang the verifier. When a kind needs the body's bytes and the verifier could not
load them, there is no verdict, and the pact's silence policy applies.

## Latency and default deadlines

Benchmarked across the standard 52-case eval set (`eval/cases/document-translation`):

| Condition Kind | Metric | Latency |
|---|---|---|
| `document.translation` | Deterministic Rules (Mean) | 0.033 ms |
| `document.translation` | Deterministic Rules (p50) | 0.005 ms |
| `document.translation` | Deterministic Rules (p95) | 0.044 ms |
| `document.translation` | Full Pipeline with LLM I/O (Estimated p95) | ~2.5 s |

### Default deadlines

- **Verdict deadline: 600 s** after open, a wide margin over the p95 model reading (~2.5 s) for provider jitter, rate limits and non-delivery challenges.
- **Settle deadline: 3600 s** after open, an hour for the seller to settle before anyone can release the escrow to the buyer.
- **`NON_DELIVERY_TIMEOUT_SEC` (default 300)**: how long the verifier waits for the seller's challenge endpoint. An unanswered challenge is no verdict, never a DENY.

```ts
export const DEFAULT_DEADLINES_BY_KIND = {
  "document.translation": { verdictSeconds: 600, settleSeconds: 3600 },
};
```
