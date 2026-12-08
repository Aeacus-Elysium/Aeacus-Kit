# Aeacus-Kit: overview

Details that would make the README too long: how the kit is tested, what each piece does and how far it
has been exercised, how the verifier decides, and the licences involved.

## How it is tested

Every layer runs against real code, not mocks of the parts that move money.

- **Contracts** — `pnpm contracts:test`: the Hardhat suites in [`contracts/test`](../contracts/test), covering every entrypoint and error, the invariants, deadlines with time travel and Permit2 witness transfers. `pnpm contracts:check` fails when the ABIs exported to `@aeacus/contracts-client` drift from the Solidity.
- **Hashing parity** — [`packages/testing/test/parity.test.ts`](../packages/testing/test/parity.test.ts) checks every TypeScript hash and EIP-712 digest against the compiled contract; [`packages/core/test/vectors`](../packages/core/test/vectors) pins the Merkle tree to Aeacus's and Accensa's vectors.
- **Unit and integration suite** — `pnpm test`. Packages and services are tested against a real in-process EVM with the deployed contracts, the real facilitator and the real verifier (`@aeacus/testing`). The Postgres-backed envelope store tests are skipped unless `TEST_DATABASE_URL` is set; CI sets it.
- **Devnet end-to-end** — `pnpm e2e:devnet` ([`e2e/devnet`](../e2e/devnet)): exact-allow, exact-refund, escrow-allow, escrow-deny and escrow-silence, with the chain and facilitator, the verifier and the seller each running as their own process, and every balance reconciled at the end.
- **Live end-to-end** — `pnpm e2e:elysium` ([`e2e/elysium`](../e2e/elysium)): the same scenarios against a real deployment. [`e2e-elysium.yml`](../.github/workflows/e2e-elysium.yml) runs it nightly once the `elysium` environment is configured, and uploads its report.
- **Rules eval** — [`services/verifier/eval/cases`](../services/verifier/eval/cases): labelled ALLOW/DENY cases scored by `pnpm eval` on every push; it gates on ≥ 90%. It scores the rules against hand-written readings, so it says nothing about the model.
- **Real-model eval** — [`services/verifier/eval/real`](../services/verifier/eval/real): labelled `document.translation` cases built from real documents, pushed through the full pipeline with the configured model. It costs money, so [`verifier-eval.yml`](../.github/workflows/verifier-eval.yml) runs it on demand and weekly, and fails below 90%.

What these cannot see: the quality of a model reading outside the labelled sets, and the behaviour of a
live Elysium deployment until `e2e:elysium` has run against it.

## The pieces

1. **[`contracts`](../contracts)** — `AeacusPact`, `AeacusRefundVault`, `AeacusSellerRegistry`, `AeacusReceiptAnchor`, and the deploy script.
2. **[`@aeacus/core`](../packages/core)** — schemas, 6-decimal amounts, hashing and EIP-712 typed data matching the contract, Merkle proofs, network config with the real-funds gate.
3. **[`@aeacus/contracts-client`](../packages/contracts-client)** — ABIs exported from the Hardhat build, typed reads (`readPact`, `readPactConfig`) and relayed calls (`/submit`).
4. **[`@aeacus/seller`](../packages/seller)** — x402 v2 paywall for Express and Hono, delivery receipts, refund and settle hooks, the delivery ledger and challenge endpoint, KMS signers, startup checks.
5. **[`@aeacus/agent`](../packages/agent)** — `readOffer`, buy (Permit2 signatures, terms checked against the listing and the frozen condition), await, pact reads, disputes, certificates, metered sessions, account top-ups.
6. **[`@aeacus/mcp`](../packages/mcp)**, **[`@aeacus/ai-tools`](../packages/ai-tools)**, **[`@aeacus/cli`](../packages/cli)** — the agent as MCP tools, as tools for agent frameworks, and as commands.
7. **[`@aeacus/adapters`](../packages/adapters)** — discovery (Bazaar listings), reputation (identity and weighting), a manual spending gate, a keypair wallet, the Witness verifier client.
8. **[`services/facilitator`](../services/facilitator)** — verifies and settles Permit2 payments for the `pact` and `pact-exact` schemes and relays pact calls; it pays the gas and is never a party to a pact.
9. **[`services/verifier`](../services/verifier)** — the Witness-compatible verifier, and the trust boundary of the protocol. It holds no money and can only sign verdicts; a missing verdict falls back to the agreed silence policy, which by default refunds the buyer.
10. **[`@aeacus/testing`](../packages/testing)** — a whole network in one process, and `pnpm devnet`.
11. **[`create-aeacus-seller`](../packages/create-aeacus-seller)** — scaffolds a seller.

## How the verifier decides

The design follows one rule from [Witness](https://github.com/fabian416/witness): **the model reads,
code decides.** A model is needed because "is this a correct Portuguese translation?" cannot be checked by
a hash, but the model only *reads*; the decision and the amount come from plain rules anyone can audit
and re-run.

1. **The terms come from the chain.** The verifier reads the pact and the seller's registered delivery key before judging, and refuses terms that disagree with them (ADR-019).
2. **The model reads.** An LLM turns the delivered document into a small structured reading, for example `{ detectedLanguage, pageCount, isTranslationOfSource, untranslatedSegments }`. It never decides anything.
3. **Code decides.** A pure rule function turns that reading and the frozen condition into ALLOW or DENY, plus an amount. The same inputs always give the same verdict.
4. **Everything is signed and kept.** The verdict is a Witness `verdict-v1` envelope recording the criteria, reason codes, model ID and policy version, signed with the verifier's key and retrievable by its hash. For escrow pacts the verifier also signs the EIP-712 attestation the contract accepts.
5. **If the model refuses, there is no verdict.** The pact falls back to its silence policy.

Example: `document.translation`, frozen before payment:

```json
{ "kind": "document.translation", "lang": "pt", "minPages": 4, "maxUntranslatedSegments": 0 }
```

| Criterion | Mandatory | Fails when |
|---|---|---|
| `language` | Yes | The detected language isn't the required one (`pt-BR` counts as `pt`) |
| `is_translation` | Yes | The document isn't a translation of the source |
| `completeness` | Yes | More untranslated segments than allowed |
| `has_pages` | Yes | Nothing was delivered |
| `page_count` | No | Fewer pages than `minPages` |

A failed mandatory criterion means DENY, and the buyer gets everything back. A short delivery is paid pro
rata: `cap × pages ÷ minPages`, rounded down. With a 1 USDC cap and 3 of 4 pages, the seller is paid
0.75 USDC and 0.25 USDC returns to the buyer. `code.review` is a second model-read kind; `file.sha256`,
`json.schema` and `http.ok` are decided without a model.

## Licences

Aeacus-Kit, contracts included, is released under the [Apache License 2.0](../LICENSE). Third-party credits
are in [NOTICE](../NOTICE).

| You may | You must | You get no |
|---|---|---|
| Use the code in open or closed-source projects, commercially or not | Include a copy of the license with any copy you distribute | Warranty of any kind |
| Modify it and distribute your changes | Mark files you changed with a notice that you changed them | Liability from the authors for losses, including funds lost through a bug |
| Sublicense and sell it | Keep the copyright, patent and attribution notices, including [NOTICE](../NOTICE) | Right to use the Aeacus name or logo to endorse your product |

The no-warranty clause matters here because this code moves money and decides who gets paid. If you run
it, the risk is yours.

### Third-party code

| Component | How it is used | License |
|---|---|---|
| [`@witness/core`](https://github.com/fabian416/witness) | Vendored in `vendor/witness-core`, adapted to EVM addresses ([UPSTREAM.md](../vendor/witness-core/UPSTREAM.md)) | Apache-2.0 |
| Accensa Merkle conformance vectors | Test data in `packages/core/test/vectors/accensa` | MIT |
| [OpenZeppelin Contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) 5.6 | Imported by the Solidity contracts | MIT |
| [viem](https://viem.sh) 2 | Chain client, signing, typed data | MIT |
| [@x402/core](https://www.npmjs.com/package/@x402/core) 2.28 | x402 v2 header encoding | Apache-2.0 |
| [zod](https://zod.dev) 4, [hono](https://hono.dev), [express](https://expressjs.com) | Schemas and HTTP | MIT |
| Hardhat, TypeScript, Vitest, ESLint, Prettier, Changesets | Development only, not shipped | MIT / Apache-2.0 |

Under section 5 of the license, anything you submit in a pull request is licensed under Apache-2.0, the
same as the rest of the repo.
