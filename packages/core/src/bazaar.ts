/**
 * Bazaar `aeacus` field schema and validator (X-06, FR-D1, FR-D2): what a discovery listing says about a
 * pact-protected route.
 */
import { z } from "zod";
import { DecimalAmount, EvmAddress, ModeSchema, SilenceSchema } from "./schemas.ts";

export const BazaarAeacusSchema = z.object({
  mode: ModeSchema,
  verifier: EvmAddress,
  silence: SilenceSchema.optional(),
  refundWindowSeconds: z.number().int().nonnegative(),
  float: DecimalAmount.optional(),
});

export type BazaarAeacusField = z.infer<typeof BazaarAeacusSchema>;

export function createBazaarAeacusField(input: BazaarAeacusField): BazaarAeacusField {
  return BazaarAeacusSchema.parse(input);
}
