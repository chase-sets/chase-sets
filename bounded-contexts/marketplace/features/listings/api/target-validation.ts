import { z } from "zod";
const identity = z.string().trim().min(1).max(200);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const mutation = z.strictObject({
  accountId: identity,
  listingId: identity,
  expectedListingVersion: revision.positive(),
  idempotencyKey: identity,
});
export const acceptListingTargetPriceSchema = mutation.extend({
  target: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("native-marketplace") }),
    z.strictObject({ kind: z.literal("channel-connection"), connectionId: identity }),
  ]),
  priceAmount: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/),
  priceCurrencyCode: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/),
  expectedTargetPriceRevision: revision,
  decision: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("seller-reference") }),
    z.strictObject({
      kind: z.literal("pricing-evaluation"),
      evaluationId: identity,
      evaluationRevision: identity,
      basePriceRevision: revision.positive(),
      standingAuthorizationId: identity,
      standingAuthorizationRevision: identity,
    }),
  ]),
});
/** What the API accepts: a seller's own decision. A price that Pricing evaluated is accepted in-process only. */
export const acceptSellerTargetPriceSchema = acceptListingTargetPriceSchema.extend({
  decision: z.strictObject({ kind: z.literal("seller-reference") }),
});
export const activateListingForChannelSchema = mutation.extend({
  connectionId: identity,
  expectedTargetPriceRevision: revision.positive(),
  allocationRevision: revision.positive(),
});
export const readAcceptedListingTargetPricesSchema = z.strictObject({
  accountId: identity,
  targets: z
    .array(z.strictObject({ listingId: identity, target: acceptListingTargetPriceSchema.shape.target }))
    .max(500),
});
