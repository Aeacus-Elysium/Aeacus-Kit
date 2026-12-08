# seller-express example

The smallest working protected seller endpoint, using Express and `@aeacus/seller` (ROADMAP K-15).

It protects `GET /translate` with HTTP 402. A buyer's agent pays 0.25 USDC on Elysium with a Permit2
signature; the facilitator settles it on-chain through the `AeacusPact` contract (and pays the gas) before
the route runs, and the response carries an `X-Aeacus-Delivery` receipt: an EIP-712 signature by the
seller's delivery key over the exact bytes served.

## Prerequisites

- A payout address (`SELLER_ADDRESS`). It needs no USDC or HYPE to receive payments.
- A separate delivery key (`SELLER_DELIVERY_KEY`) that holds no funds, published with `setDeliveryKey` on
  the `AeacusSellerRegistry` so the verifier can check your receipts.
- For exact-refund mode, a funded float in the `AeacusRefundVault` (`REFUND_VAULT_ADDRESS`).

## Configuration

```bash
PORT=4000
AEACUS_NETWORK=elysium-testnet           # elysium | elysium-testnet | local
ELYSIUM_RPC_URL=…
USDC_ADDRESS=0x…
PACT_CONTRACT_ADDRESS=0x…
REFUND_VAULT_ADDRESS=0x…
FACILITATOR_URL=…
FACILITATOR_API_KEY=…                    # if your facilitator requires one
SELLER_ADDRESS=0x…
SELLER_DELIVERY_KEY=0x…                  # 32-byte hex private key; never your payout key
VERIFIER_ADDRESS=0x…                     # must be the pact contract's verifier
VERIFIER_URL=…
```

## Run

```bash
node --env-file=.env examples/seller-express/src/index.ts
```

At startup it checks that the RPC serves the configured chain, that the pact contract pays in your USDC
and trusts your verifier, and that the refund vault belongs to that contract. If any check fails it does
not start.

## Endpoints

- `GET /health`: `{ ok: true, seller: "0x…" }`.
- `GET /translate?to=es&text=Hello`: `402 Payment Required` with the pact terms when unpaid; after a
  settled payment, `200 OK` with the result and `X-Aeacus-Delivery`.
