/**
 * Signs `X-Aeacus-Delivery` over the exact response body (ADR-012): an EIP-712 `Delivery(pactId,
 * bodySha256)` signature by the seller's delivery key, under the pact contract's domain. The buyer and the
 * verifier check it against the delivery key in the seller's terms.
 */
import { createHash } from "node:crypto";
import { deliveryMessage, DeliveryReceiptSchema, isTypedSignatureBy, deliveryTypedData, type Deployment, type DigestSigner } from "@aeacus/core";

export const DELIVERY_HEADER = "X-Aeacus-Delivery";

/** Returns `sha256=<body hash>; sig=<0x signature>`. */
export function signDelivery(d: Deployment, pactId: string, body: Uint8Array, signer: DigestSigner): string {
  const bodySha256 = createHash("sha256").update(body).digest("hex");
  const signature = signer.signDigest(deliveryMessage(d, pactId, bodySha256));
  return `sha256=${bodySha256}; sig=${signature}`;
}

export function parseDeliveryHeader(header: string): { bodySha256: string; signature: string } | null {
  const match = /^\s*sha256=([0-9a-fA-F]{64});\s*sig=(0x[0-9a-fA-F]{130})\s*$/.exec(header);
  if (!match) return null;
  return { bodySha256: match[1]!.toLowerCase(), signature: match[2]! };
}

/**
 * Checks a delivery receipt: the header parses, its hash is the body's, and the signature is by
 * `deliveryKey` for this pact on this deployment.
 */
export async function verifyDelivery(d: Deployment, pactId: string, body: Uint8Array, header: string, deliveryKey: string): Promise<boolean> {
  const parsed = parseDeliveryHeader(header);
  if (!parsed || !DeliveryReceiptSchema.safeParse({ pactId, ...parsed }).success) return false;
  if (createHash("sha256").update(body).digest("hex") !== parsed.bodySha256) return false;
  return isTypedSignatureBy(deliveryTypedData(d, pactId, parsed.bodySha256), parsed.signature, deliveryKey);
}
