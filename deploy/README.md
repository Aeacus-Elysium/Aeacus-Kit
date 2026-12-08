# Deploying Aeacus to Elysium

This runbook takes Aeacus from source to a live deployment on Elysium. It covers the contracts, the
facilitator, the verifier, and a seller.

> **The contracts are unaudited.** Have `contracts/src` audited (ROADMAP E-11) before you put real USDC
> behind them on Elysium mainnet. Run the whole runbook on `elysium-testnet` or a local devnet first.

| Network           | `AEACUS_NETWORK`  | Chain id | Gas token | USDC                                         |
| ----------------- | ----------------- | -------- | --------- | -------------------------------------------- |
| Elysium mainnet   | `elysium`         | 99901    | HYPE      | `0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65` |
| Elysium testnet   | `elysium-testnet` | 99801    | HYPE      | your test token (6 decimals)                 |
| Local devnet      | `local`           | 31337    | ETH       | deployed by `pnpm e2e:devnet`                |

Permit2 is the canonical `0x000000000022D473030F116dDEE9F6B43aC78BA3` on every network. The deploy script
checks that it exists.

## 0. Before you start

```bash
pnpm install
pnpm build
pnpm contracts:test      # the Foundry suite
pnpm contracts:check     # the committed ABIs and bytecode match contracts/src
pnpm test
pnpm e2e:devnet          # every scenario against a local chain, end to end
```

Decide on these keys. Each one has a single job:

| Key                    | Job                                                        | Holds                           |
| ---------------------- | ---------------------------------------------------------- | ------------------------------- |
| Deployer               | pays for the deployment, then has no role                  | a little HYPE                   |
| Admin (`AEACUS_ADMIN`) | may replace the verifier and the anchorers                 | nothing. **Use a multisig.**    |
| Verifier               | signs verdicts; escrow pacts accept only its key           | nothing                         |
| Facilitator            | submits payments and pact calls, and pays their gas        | HYPE, topped up                 |
| Seller payout          | receives the USDC and signs settle authorizations          | the seller's earnings           |
| Seller delivery        | signs delivery receipts                                    | nothing                         |

Never reuse one key for two jobs. On mainnet, keep the verifier and payout keys out of plain env files
where you can (see "Known limits" below).

## 1. Deploy the contracts

Create `.env.deploy`, and keep it out of git:

```bash
AEACUS_NETWORK=elysium
ELYSIUM_RPC_URL=https://rpc.elysium.kinetiq.xyz
DEPLOYER_PRIVATE_KEY=0x...
AEACUS_ADMIN=0x...                 # the multisig
VERIFIER_ADDRESS=0x...             # the verifier key's address
USDC_ADDRESS=0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65
# MAX_PACT_DURATION=2592000        # optional, seconds
# RECEIPT_ANCHORER_ADDRESS=0x...   # optional; set only when the deployer is the admin
AEACUS_CONFIRM_REAL_FUNDS=true     # required on mainnet
# AEACUS_ALLOW_EOA_ADMIN=true      # only if the admin is deliberately not a contract
```

First, dry-run. It checks the chain id, the Cancun opcodes, Permit2, the USDC decimals, and the deployer's
gas, and it spends nothing:

```bash
pnpm build && node --env-file=.env.deploy contracts/scripts/deploy.ts --dry-run
```

Then deploy. Use `pnpm run deploy` rather than `pnpm deploy`, because `pnpm deploy` is a pnpm built-in:

```bash
pnpm build && node --env-file=.env.deploy contracts/scripts/deploy.ts
```

The script reads every contract back and fails on any mismatch. It writes the addresses to
`deployments/<network>-<chainId>.json` and prints the environment the services need:
`PACT_CONTRACT_ADDRESS`, `REFUND_VAULT_ADDRESS`, `RECEIPT_ANCHOR_ADDRESS` and `SELLER_REGISTRY_ADDRESS`.
Commit the deployment file.

`AEACUS_ADMIN` is set as the admin when the contracts are constructed, so the multisig has nothing to
accept. Later handovers use two steps: `transferAdmin` from the current admin, then `acceptAdmin` from the
new one. Check a pact at any time with `aeacus pact <pactId>`.

## 2. Run the facilitator

The facilitator verifies and settles x402 payments, and relays pact calls (`recordVerdict`, `settleBySig`,
`closeMeterBySig` and `release`). It pays the gas for all of them. Full reference:
[services/facilitator/README.md](../services/facilitator/README.md).

```bash
AEACUS_NETWORK=elysium
AEACUS_CONFIRM_REAL_FUNDS=true
ELYSIUM_RPC_URL=https://rpc.elysium.kinetiq.xyz
USDC_ADDRESS=0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65
PACT_CONTRACT_ADDRESS=0x...
FACILITATOR_PRIVATE_KEY=0x...
FACILITATOR_API_KEYS=key-for-seller-a,key-for-verifier   # required on mainnet (or FACILITATOR_ALLOW_OPEN=true)
```

```bash
pnpm build && node --env-file=.env.facilitator services/facilitator/dist/main.js
# or: docker build -f services/facilitator/Dockerfile -t aeacus-facilitator .
```

- **Fund it with HYPE and watch `GET /health`.** It reports `relayerBalance` and returns `ok: false` once the
  relayer is empty. When it runs out of gas, it stops paying sellers.
- It refuses to start against a wrong chain, a contract address with no code, or a contract that pays in
  another token.
- Hardening checklist: [docs/facilitator-hardening.md](../docs/facilitator-hardening.md). API reference:
  [docs/facilitator-api.md](../docs/facilitator-api.md).

## 3. Run the verifier

The verifier judges a delivery against the pact's condition and signs the verdict. For escrow pacts it
records the verdict on-chain through the facilitator. On a DENY, it also releases the escrow to the buyer. A
request whose receipt or evidence doesn't check out is refused (HTTP 400) and nothing is signed.

```bash
NODE_ENV=production
AEACUS_NETWORK=elysium
AEACUS_CONFIRM_REAL_FUNDS=true
ELYSIUM_RPC_URL=https://rpc.elysium.kinetiq.xyz
PACT_CONTRACT_ADDRESS=0x...
SELLER_REGISTRY_ADDRESS=0x...       # where sellers publish delivery keys and challenge URLs
REFUND_VAULT_ADDRESS=0x...          # for exact-refund disputes
FACILITATOR_URL=https://facilitator.example.com
FACILITATOR_API_KEY=key-for-verifier
VERIFIER_PRIVATE_KEY=0x...          # must match VERIFIER_ADDRESS from step 1
VERIFIER_PUBLIC_URL=https://verifier.example.com   # where envelopes are served
VERIFIER_DATABASE_URL=postgres://...                # required in production: envelopes must survive restarts
VERIFIER_PROVIDER=openai            # the model adapter speaks the OpenAI chat-completions API
VERIFIER_MODEL=...
VERIFIER_LLM_API_KEY=...
# LLM_BASE_URL=https://...          # required for any provider other than openai (its OpenAI-compatible endpoint)
EVIDENCE_BUCKET_URL=https://...
```

```bash
pnpm build && node --env-file=.env.verifier services/verifier/src/main.ts
# or: docker build -f services/verifier/Dockerfile -t aeacus-verifier .
```

Check that `GET /health` reports the same verifier address the pact contract trusts. Operations and key
handling: [docs/verifier-ops-and-keys.md](../docs/verifier-ops-and-keys.md).

## 4. Onboard a seller

```bash
npm create aeacus-seller@latest my-shop -- --mode escrow   # or --mode exact-refund
cd my-shop && npm install && cp .env.example .env
```

1. Fill in `.env`. Every mode needs `AEACUS_NETWORK`, `ELYSIUM_RPC_URL`, `USDC_ADDRESS`,
   `PACT_CONTRACT_ADDRESS`, `SELLER_REGISTRY_ADDRESS`, `FACILITATOR_URL` (and `FACILITATOR_API_KEY`),
   `SELLER_ADDRESS`, `SELLER_DELIVERY_KEY`, `VERIFIER_ADDRESS` and `VERIFIER_URL`.
2. Publish the delivery key and the challenge URL. This needs a little HYPE in the seller wallet
   (`SELLER_PRIVATE_KEY`), and reads `.env`:

   ```bash
   npm run publish-keys -- --challenge-url https://shop.example.com/aeacus/challenge
   ```

3. **Exact-refund:**
   - Set `REFUND_VAULT_ADDRESS`, `REFUNDER_PRIVATE_KEY` (a refund-only key with a little HYPE) and
     `SELLER_REFUND_URL` (`https://<host>/aeacus/refund`).
   - Deposit a USDC float into the `AeacusRefundVault`.
   - Call `setRefundPolicy(<refunder address>, 86400)` from the seller wallet.

   On a DENY, the buyer's agent posts the signed envelope to the refund URL, and the server refunds from the
   float. The server refuses to start with no vault, an empty float, or a window shorter than the one its
   routes promise.
4. **Escrow:** the server settles every ALLOW automatically (`watchAndSettle`). It signs with the payout key,
   `KMS_ENDPOINT`, or `SELLER_PRIVATE_KEY` for development. An ALLOW not settled before its settle deadline
   goes back to the buyer. The watcher looks back 10,000 blocks on start, so don't stay down longer than that.
5. Start it with `npm start`. The startup checks refuse:
   - a wrong chain, token, contract or verifier
   - a registry entry that doesn't match the delivery key

## 5. Prove it on testnet

Set the `elysium` GitHub environment's secrets and run `.github/workflows/e2e-elysium.yml`, or run it
locally:

```bash
pnpm e2e:elysium
```

It runs exact-allow, exact-refund, escrow-allow, escrow-deny and escrow-silence against the live network,
and prints every transaction hash.

## Release tarballs

The packages aren't on npm. `create-aeacus-seller` installs them from the GitHub release's tarballs. Push a
`v<version>` tag, and `.github/workflows/release-tarballs.yml` packs every package
(`node scripts/pack-release.mjs`) and attaches the tarballs and `SHA256SUMS` to the release.

## Known limits (read before mainnet)

- **The contracts are unaudited** (E-11).
- **The verifier key lives in an environment variable.** KMS signing for the verifier is not built yet
  (E-17). Run the verifier on a host only you control. If you suspect the key has leaked, rotate it with
  `setVerifier` from the admin multisig. Pacts already open keep the verifier they were opened with, so keep
  the old key available to finish them (see docs/verifier-ops-and-keys.md).
- **Exact-refund refunds depend on the seller.** The vault holds the seller's float, but only the seller (or
  its refunder) can call `refund`. The template does this automatically when a buyer posts a DENY. A seller
  that empties its float or goes offline can still fail to refund. Escrow is the mode where the buyer's
  protection doesn't depend on the seller.
- **The facilitator is a single hot wallet with a serial send queue.** If it goes down, payments stop. Pacts
  stay safe either way: after the deadlines, anyone can call `release` directly on the contract.
- **A verdict is first come, first served.** The verifier judges each pact once. Requests whose receipt or
  evidence doesn't check out are refused rather than judged. The verifier doesn't authenticate who asks.
