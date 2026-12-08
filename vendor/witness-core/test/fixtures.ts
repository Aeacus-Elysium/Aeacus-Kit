import { generatePrivateKey } from "viem/accounts";
import { envelopeSignerFromKey } from "../src/envelope.ts";
import { conditionHash, type EscrowFacts, type EvidenceItem, type PurchaseCondition, type TaskCondition } from "../src/index.ts";

export const lendoor = envelopeSignerFromKey(generatePrivateKey());
export const store = envelopeSignerFromKey(generatePrivateKey());
export const parent = envelopeSignerFromKey(generatePrivateKey());
export const sasha = envelopeSignerFromKey(generatePrivateKey());
export const verifierKey = envelopeSignerFromKey(generatePrivateKey());
export const stranger = envelopeSignerFromKey(generatePrivateKey());

/** USDC on Elysium (chain 99901). */
export const USDC = { code: "USDC", chainId: 99901, token: "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65" };

/** Lendoor flow: credit for Ana's washing machine, paid to the store against an invoice. */
export const condition: PurchaseCondition = {
  version: "1",
  kind: "purchase",
  payer: lendoor.address,
  receiver: store.address,
  receiverName: "Casa Hogar Electro",
  asset: USDC,
  maxAmount: "290",
  category: "electrodomésticos",
  items: ["lavarropas"],
  window: { notBefore: "2026-10-25T00:00:00Z", notAfter: "2026-11-15T23:59:59Z" },
  settlement: { role: "escrow_funded" },
  evidence: { type: "invoice_photo", mustShow: ["merchant name", "date", "items", "total"] },
  sourceText: "Crédito de 290 USDC para que Ana compre un lavarropas en Casa Hogar Electro; se paga a la tienda contra factura.",
};

/** Piggy flow: Sasha's allowance when the bed is made. The release is the payment. */
export const taskCondition: TaskCondition = {
  version: "1",
  kind: "task",
  payer: parent.address,
  receiver: sasha.address,
  receiverName: "Sasha",
  asset: USDC,
  maxAmount: "2",
  task: { title: "Hacer la cama", doneWhen: ["la cama está tendida", "la almohada está en su lugar", "no hay ropa sobre la cama"] },
  window: { notBefore: "2026-10-25T00:00:00Z", notAfter: "2026-11-01T23:59:59Z" },
  settlement: { role: "payee_prepaid" },
  evidence: { type: "task_photo", mustShow: ["the task done"] },
  sourceText: "2 USDC para Sasha cuando haga la cama, antes del domingo.",
};

export const goodFacts: EscrowFacts = {
  milestoneReceiver: store.address,
  milestoneAmount: "290",
  fundedAt: "2026-10-25T18:00:00Z",
  fundingTxHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
  evidenceSubmittedAt: "2026-10-30T15:00:00Z",
  committedConditionHash: conditionHash(condition),
};

export const taskFacts: EscrowFacts = {
  milestoneReceiver: sasha.address,
  milestoneAmount: "2",
  fundedAt: "2026-10-25T21:00:00Z",
  fundingTxHash: "0x2222222222222222222222222222222222222222222222222222222222222222",
  evidenceSubmittedAt: "2026-10-26T18:30:00Z",
  committedConditionHash: conditionHash(taskCondition),
};

export const receiptEvidence: EvidenceItem = {
  type: "invoice_photo",
  uri: "s3://evidence/ana-1/factura.jpg",
  sha256: "a".repeat(64),
  mimeType: "image/jpeg",
  uploader: store.address,
  createdAt: "2026-10-30T15:00:00Z",
};
