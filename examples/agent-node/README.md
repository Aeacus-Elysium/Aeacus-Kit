# agent-node example

The smallest working autonomous buyer using `@aeacus/agent` (ROADMAP K-15).

It reads what a pact-protected seller offers, refuses anything above its spend cap or judged by a verifier
it does not trust, pays in USDC on Elysium, and checks the seller's signed `X-Aeacus-Delivery` receipt
before it believes what arrived.

## Prerequisites

An agent key funded with USDC. It needs no HYPE: every payment is a Permit2 signature the facilitator
submits and pays the gas for.

```bash
pnpm build
node packages/cli/dist/index.js agent-create                 # prints an address and its key
FUNDER_PRIVATE_KEY=0x… node packages/cli/dist/index.js agent-topup <agent-address> 5
```

For a free local chain, `pnpm devnet` prints a ready environment with a funded agent.

## Configuration

```bash
AEACUS_NETWORK=elysium-testnet          # elysium (mainnet) also needs AEACUS_CONFIRM_REAL_FUNDS=true
ELYSIUM_RPC_URL=…
USDC_ADDRESS=0x…
PACT_CONTRACT_ADDRESS=0x…
RECEIPT_ANCHOR_ADDRESS=0x…
FACILITATOR_URL=…
AGENT_PRIVATE_KEY=0x…                   # the buyer's key; keep it secret
SELLER_URL=http://localhost:4000/translate
VERIFIER_ADDRESS=0x…                    # the verifier you trust
VERIFIER_URL=…
MAX_PRICE=0.25                          # optional spend cap per purchase, in USDC
```

Nothing has a default: a missing value stops the agent before it pays.

## Run

1. Start a seller (for example `examples/seller-express`).
2. Run the agent:

```bash
node --env-file=.env examples/agent-node/src/index.ts
```

It prints the offer, the pact id and payment transaction, whether the receipt verified, and the delivered
body. Pass `payment` to `runAgentBuyer` to use your own payment provider.
