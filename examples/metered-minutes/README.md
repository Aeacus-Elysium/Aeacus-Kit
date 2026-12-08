# Metered-Minutes Example (Pay-Per-Minute)

Pay-per-minute usage with signed usage vouchers on Aeacus, crediting **Ficha** for the design idea: pay for
the units used and get the rest back (ADR-010, FR-X1, PRD §6).

## How it works

1. The buyer's agent opens a **metered escrow pact** on `POST /session`: it locks a cap (0.25 USDC) in the
   `AeacusPact` contract and names a **meter key**, a fresh key that will sign its usage.
2. While the session runs, the agent's `startMeterLoop` signs cumulative EIP-712 `UsageVoucher(pactId, units)`
   vouchers (1, 2, 3 … minutes) and sends each to the seller.
3. The seller's `createMeterHook` checks each voucher against the meter key **read from the pact on-chain**
   (never from the request) and keeps the highest.
4. On `POST /meter/stop` the seller signs a close authorization with its payout key; the facilitator
   submits `closeMeterBySig` and pays the gas. The contract pays the seller `units × unitPrice` and returns
   the rest of the cap to the buyer in the same transaction.

## Run it

The demo starts a local in-process EVM with the real Aeacus contracts, facilitator and verifier, so it needs
no configuration and touches no real funds:

```bash
pnpm build
node examples/metered-minutes/src/index.ts
```

For a deployment on Elysium, use `createMeteredServer` with your seller configuration (see
`examples/seller-express`) and `startMeteredClient` with your agent.

## Credits

Special credit to the **Ficha** project for pioneering micro-metered signed usage vouchers.
