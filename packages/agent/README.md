# @aeacus/agent

The buyer runtime: find a seller, buy under a pact, get the verdict, and get the money back when a delivery
fails. Agents never need gas: payments are Permit2 signatures, and the facilitator submits them.

```ts
import { createAeacus } from "@aeacus/agent";
import { loadNetworkConfig } from "@aeacus/core";
import { DiscoveryBazaar, GateManual, ReputationIdentity, VerifierWitness, WalletKeypair } from "@aeacus/adapters";

// AEACUS_NETWORK, ELYSIUM_RPC_URL, USDC_ADDRESS, PACT_CONTRACT_ADDRESS, FACILITATOR_URL
const network = loadNetworkConfig(process.env);
const verifier = new VerifierWitness({ verifierUrl: process.env.VERIFIER_URL!, verifierAddress: process.env.VERIFIER_ADDRESS! });
const agent = createAeacus({
  network,
  wallet: new WalletKeypair(process.env.AGENT_PRIVATE_KEY!),
  verifierUrl: process.env.VERIFIER_URL!,
  adapters: {
    discovery: new DiscoveryBazaar({ listings: [] }),
    reputation: new ReputationIdentity(),
    gate: new GateManual({ maxAutoApproveAmount: "1" }),
    verifier,
  },
});

const pact = await agent.buy(listing, { condition, idempotencyKey: "order-42" });
// Publish pact.body where the verifier can read it (your evidence bucket), then:
const state = await agent.await(pact, { evidence: [{ uri, sha256, mimeType: "application/json" }] });
// escrow: "settled" (ALLOW) or "released" (DENY, money back); exact-refund: "paid" (ALLOW) or "refunded" (DENY)
```

| Call | What it does |
| --- | --- |
| `find(query)` | Ranks sellers from the discovery adapter. |
| `buy(listing, options)` | Pays under a pact (escrow or exact-refund). Returns the delivery, its receipt and the terms. |
| `await(pact, { evidence })` | Gets the verdict. **Escrow:** makes sure the verdict is recorded on-chain and that a DENY is released. **Exact-refund:** claims a DENY at the seller's refund URL. |
| `pact(pactId)` | Reads the on-chain state, amounts and deadlines, and whether `release` would pay now. |
| `release(pactId)` | **Escrow:** returns the cap to the buyer once the contract allows it. |
| `dispute({ terms, evidence })` | Gets a fresh verdict inside the refund window (`dispute-1` to `dispute-3`). |
| `certificate(pactId)` | Needs a certificate service at `CERTIFICATE_URL`. None ships with the Kit yet. |
