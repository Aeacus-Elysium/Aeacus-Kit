# {{name}}

A seller endpoint protected by an [Aeacus](https://github.com/Aeacus-Elysium/Aeacus-Kit) pact: `GET {{route}}` for
{{price}} USDC, in {{mode}} mode, on Elysium.

{{installNote}}

## Run it

```bash
{{install}}
cp .env.example .env        # then fill in the network, your addresses and SELLER_DELIVERY_KEY
node --env-file=.env src/index.ts
```

Check it is up, then see the terms a buyer gets:

```bash
curl http://localhost:4000/health
curl -i "http://localhost:4000{{route}}?to=pt"     # 402 Payment Required, with the pact terms
```

## What to change

- `src/settings.ts`: the route, the price and the mode.
- `condition()` in `src/index.ts`: what "delivered correctly" means. It is frozen into the pact before the
  buyer pays, and the verifier judges your delivery against it.
- `deliver()` in `src/index.ts`: what you actually sell.

The server also serves `POST /aeacus/challenge` (the verifier asks whether a buyer with no receipt was served),
and in exact-refund mode `POST /aeacus/refund` (a buyer's agent posts the verifier's signed DENY and is refunded
from your vault float). Both must be reachable at the public URLs you publish.

## Before you take a payment

- `SELLER_DELIVERY_KEY` signs your delivery receipts. Use a fresh key that holds no funds, publish its
  address on the `AeacusSellerRegistry`, and never commit it:
  `node -e "console.log('0x' + require('node:crypto').randomBytes(32).toString('hex'))"`
- Publish your delivery key and your challenge URL in the seller registry. This needs a little HYPE for gas
  in the seller wallet, and reads `SELLER_PRIVATE_KEY`, `SELLER_DELIVERY_KEY` and `SELLER_REGISTRY_ADDRESS`
  from `.env`:
  `npm run publish-keys -- --challenge-url https://<your host>/aeacus/challenge`
- {{modeNote}}
- The server checks at startup that the RPC serves your chain, that the pact contract pays in your USDC and
  trusts your verifier, that your refund vault float is funded (exact-refund), and that the registry holds
  your delivery key (when `SELLER_REGISTRY_ADDRESS` is set).
- Try it on `elysium-testnet` or a local devnet first. Have the contracts audited before you take real funds
  on Elysium mainnet.
