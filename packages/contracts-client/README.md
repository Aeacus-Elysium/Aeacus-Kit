# @aeacus/contracts-client

Typed access to the Aeacus contracts (`AeacusPact`, `AeacusRefundVault`, `AeacusReceiptAnchor`,
`AeacusSellerRegistry`) with viem: ABIs and bytecode, pact reads, deployment, and the `/pact/submit` relay
client (`@aeacus/contracts-client/submit`).

`src/generated.ts` is written from the compiled contracts by `pnpm --filter @aeacus/contracts export`.
**Never edit it by hand**; CI fails when it is stale.
