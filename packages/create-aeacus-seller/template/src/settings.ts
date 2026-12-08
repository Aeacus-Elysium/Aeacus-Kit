/**
 * What this endpoint sells. `create-aeacus-seller` wrote these from the options you gave; edit them
 * here, not in `index.ts`.
 */
export const settings = {
  /** "exact-refund": paid directly, refunded from your AeacusRefundVault float on a DENY. "escrow": held by the pact contract until a verdict. */
  mode: "exact-refund" as "exact-refund" | "escrow",
  /** Price per call in USDC, as a decimal string. */
  price: "0.25",
  /** The path buyers call. */
  route: "/translate",
};
