# @aeacus/testing

Test your seller or your agent against a whole Aeacus network in one process: a real EVM with the Aeacus
contracts, Permit2 and USDC deployed, the real facilitator and the real verifier. There are no external
keys and no external chain; each test gets its own network.

```ts
import { Hono } from "hono";
import { pactHono } from "@aeacus/seller";
import { createTestNetwork } from "@aeacus/testing";

const net = await createTestNetwork();

// Your seller, with config and keys from the network (its delivery key is published in the registry).
const seller = await net.seller();
const app = new Hono();
app.use("/answer", pactHono(myRoute, seller.config, seller.facilitator));
app.post("/answer", (c) => c.json({ answer: 42 }));
await net.mount("https://shop.test", app);

// A funded agent buys from it.
const { agent, address } = await net.agent({ balance: "5" });
const offer = await net.offer("https://shop.test/answer", { method: "POST" });
const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "t1" });

await net.balance(address);   // "4.75"
await net.verdict(bought);    // { verdict: "ALLOW", amount: "0.25", envelopeRef: "verdict-v1 sha256=…" }
```

## What is real

| Part | In the test network |
|---|---|
| Contracts | The compiled `AeacusPact`, `AeacusRefundVault`, `AeacusSellerRegistry` and `AeacusReceiptAnchor`, on an in-process EVM (Hardhat's), with Permit2 at its canonical address |
| Facilitator | The real `services/facilitator` app: every payment is verified and settled on the chain |
| Verifier | The real one (`@aeacus/verifier`): same checks of the terms against the chain, same signer. Model-free conditions (`json.schema`, `file.sha256`, `http.ok`) are judged exactly as in production |
| Seller middleware, agent, verifier client | The real packages |

A request to an origin nothing is mounted at throws, so a test never reaches the internet by accident.

## API

- `await createTestNetwork({ model? })`: a new network. Pass a `model` (the verifier's `ModelAdapter`) to judge conditions that need one; without it, those get no verdict.
- `await net.seller({ challengeUrl?, refundWindowSeconds?, overrides? })` returns `{ config, facilitator, address, key, deliveryKey }`. Pass `config` and `facilitator` to `pact()` or `pactHono()`.
- `await net.agent({ balance?, maxSpend? })` returns `{ agent, address, wallet }`: a funded agent wired to the network.
- `await net.mount(origin, app)` serves a Hono app, an Express app or a fetch handler.
- `await net.offer(url, { method? })` reads a paid route's 402 and returns `{ listing, condition, requirement }` for `buy`.
- `await net.verdict(pact, { milestone? })` publishes the delivered body as evidence and asks the verifier. For escrow, the verdict is recorded on the contract.
- `await net.balance(address)`, `await net.pact(pactId)`, `net.settle(pactId, amount?)`, `net.release(pactId)`.
- `net.chain`: the devchain: `advance(seconds)`, `now()`, `newAccount(usdc?)`, `mintUsdc`, `setGas`, `addresses`, `publicClient`, `serve()` (JSON-RPC on 127.0.0.1, for code that needs a URL).
- `net.failNext({ kind })`: make the next facilitator call `reject`, refuse the seller (`unauthorized`), or be down during `verify-outage` or `settle-outage`.
- `net.verifierAddress`, `net.networkConfig`, `net.putEvidence(bytes)`, `net.fetch`, `await net.close()`.

## Escrow in a test

```ts
const bought = await agent.buy(offer.listing, { condition: offer.condition, idempotencyKey: "t2" });
await agent.pact(bought.terms.pactId);   // { state: "funded", release: { now: false, why: "…" } }

await net.chain.advance(601);            // past the verdict deadline, no verdict
await net.release(bought.terms.pactId);  // the cap goes back to the buyer
```

## A local devnet

`pnpm devnet` starts the same chain and facilitator as long-running processes, funds a seller and an
agent, publishes the seller's delivery key, and prints the environment for every service.
