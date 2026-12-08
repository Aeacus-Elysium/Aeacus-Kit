/**
 * @aeacus/testing: a real Aeacus network in one process, for tests (ROADMAP K-28): an EVM with the Aeacus
 * contracts, the facilitator, the verifier, funded agents and your seller app.
 */
export { createTestNetwork, TestNetwork, VERIFIER_ORIGIN, type TestNetworkOptions, type FacilitatorFailure, type TestSeller, type TestAgent, type Offer } from "./network.ts";
export { startLocalStack, type LocalStack, type LocalStackOptions } from "./stack.ts";
export { createDevchain, type Devchain, type DevchainOptions } from "./devchain.ts";
