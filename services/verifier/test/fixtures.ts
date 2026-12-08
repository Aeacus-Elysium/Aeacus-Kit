/** Shared verifier test fixtures: real secp256k1 keys, real pact ids, real EIP-712 delivery receipts. */
import { conditionHash, deliveryMessage, pactId, type Deployment, type PactTerms } from "@aeacus/core";
import { envelopeSignerFromKey, type EnvelopeSigner } from "@witness/core";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export const newSigner = (): EnvelopeSigner => envelopeSignerFromKey(generatePrivateKey());
export const addr = (): `0x${string}` => privateKeyToAccount(generatePrivateKey()).address;

export const DEPLOYMENT: Deployment = { chainId: 99901, pactContract: "0x5555555555555555555555555555555555555555" };
export const BUYER = addr();
export const SELLER = addr();

/** Terms whose pact id is really derived from the deployment, parties, nonce and condition. */
export function makeTerms(o: Partial<PactTerms> & { verifier: string; deliveryKey?: string }): PactTerms {
  const condition = o.condition ?? { kind: "document.translation", lang: "es", minPages: 1, maxUntranslatedSegments: 0 };
  const buyer = o.buyer ?? BUYER;
  const seller = o.seller ?? SELLER;
  const nonce = o.nonce ?? "1";
  const chainId = o.chainId ?? DEPLOYMENT.chainId;
  const pactContract = o.pactContract ?? DEPLOYMENT.pactContract;
  const condHash = conditionHash(condition);
  return {
    mode: "exact-refund",
    resourceUrl: "https://seller.test/api/translate",
    cap: "1",
    metered: false,
    refundWindowSeconds: 86_400,
    ...o,
    pactId: o.pactId ?? pactId({ chainId, pactContract, buyer, seller, nonce: BigInt(nonce), conditionHash: condHash }),
    chainId,
    pactContract,
    buyer,
    seller,
    nonce,
    condition,
    conditionHash: o.conditionHash ?? condHash,
  };
}

/** A real `X-Aeacus-Delivery` value: the delivery key's EIP-712 signature over this pact and body hash. */
export function receiptFor(terms: PactTerms, bodySha256: string, signer: EnvelopeSigner, d: Deployment = { chainId: terms.chainId, pactContract: terms.pactContract }): string {
  return `sha256=${bodySha256}; sig=${signer.signDigest(deliveryMessage(d, terms.pactId, bodySha256))}`;
}
