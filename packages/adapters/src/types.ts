/** Adapter interfaces. ARCHITECTURE.md §8.6. */
import type { Mode, PactTerms, TypedDataSigner, Verdict } from "@aeacus/core";
export type { Mode, PactTerms, Verdict };

export interface SearchQuery {
  query: string;
  maxPrice?: string;
  modes?: Mode[];
}

export interface SellerListing {
  resourceUrl: string;
  seller: string;
  mode: Mode;
  price: string;
  verifier: string;
  silence?: "refund" | "pay";
  /** Exact-refund: how long after payment the seller's refund vault may refund it. */
  refundWindowSeconds: number;
  /** Exact-refund: the seller's refund vault float, shown to buyers. */
  refundFloat?: string;
}

export interface RankedListing extends SellerListing {
  score: number;
  explanation?: string;
}

export interface BudgetRequest {
  agent: string;
  amount: string;
  asset: "USDC";
  expiresAt?: string;
}

export interface BudgetResult {
  approved: boolean;
  /** A transaction that moved budget to the agent, when the gate funded it. */
  fundingTx?: string;
  /** Why the budget was refused. */
  reason?: string;
}

/** An evidence item the verifier can load: `uri` must resolve under its evidence bucket. */
export interface VerdictEvidence {
  uri: string;
  sha256: string;
  mimeType: string;
  /** Default `document`. */
  type?: "document" | "invoice_photo" | "receipt_photo" | "delivery_note_photo" | "task_photo";
  /** Default: the pact's buyer. */
  uploader?: string;
  /** Default: now. */
  createdAt?: string;
}

export interface VerdictInput {
  terms: PactTerms;
  evidence: VerdictEvidence[];
  deliveryReceipt?: string;
  /** `delivery` (default), or `dispute-<n>` for a dispute inside the refund window. */
  milestone?: "delivery" | `dispute-${number}`;
}

export interface VerdictOutput {
  verdict: Verdict;
  /** Decimal USDC, e.g. "1". */
  amount: string;
  /** `verdict-v1 sha256=<hex> …`: the signed envelope's reference (fetch it at `/v1/envelopes/<hex>`). */
  envelopeRef: string;
  /** The verifier-signed verdict-v1 envelope itself: an exact-refund buyer sends it to the seller's refund URL. */
  envelope?: unknown;
  /** The on-chain attestation, for escrow pacts; absent for disputes and exact-refund pacts. */
  attestation?: unknown;
  /**
   * What the verifier did with the attestation on-chain: the `recordVerdict` transaction, the `release` of a
   * DENY, or why it could not. Absent when the verifier does not record verdicts itself.
   */
  onChain?: { recorded?: string; released?: string; error?: string };
}

export interface Discovery {
  search(query: SearchQuery): Promise<SellerListing[]>;
}

export interface Reputation {
  rank(listings: SellerListing[]): Promise<RankedListing[]>;
}

export interface Gate {
  approveBudget(request: BudgetRequest): Promise<BudgetResult>;
}

/** The agent's key: its address, and a signer for the EIP-712 payment authorizations (Permit2, EIP-2612). */
export interface Wallet {
  address(): `0x${string}`;
  readonly signer: TypedDataSigner;
}

export interface Verifier {
  requestVerdict(input: VerdictInput): Promise<VerdictOutput>;
  verifyEnvelope(envelopeRef: string): Promise<boolean>;
}
