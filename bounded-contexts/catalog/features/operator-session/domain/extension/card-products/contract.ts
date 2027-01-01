import { z } from "zod";
import { tcgplayerSetNameUnits } from "../set-names/contract";
import {
  providerIdentifier,
  providerLabel,
  tcgplayerSealedProductObservationLimits,
} from "../sealed-products/contract";

// Shared browser/server grammar for the cards of one TCGplayer set. A card is only named here: no price,
// SKU, listing or seller field crosses it.
// Issue: https://github.com/chase-sets/chase-sets/issues/14212
export const tcgplayerCardProductObservationLimits = Object.freeze({
  maxPostBytes: tcgplayerSealedProductObservationLimits.maxPostBytes,
  maxProducts: 500,
});

// The games whose card source names no TCGplayer product, or not for every card, so the extension reads it.
const cardProductGames = ["yugioh", "one-piece", "pokemon"];
export const cardProductUnits: readonly Readonly<{ unitKey: string; productLineId: number }>[] = Object.freeze(
  tcgplayerSetNameUnits.flatMap(({ unitKey, productLineId }) =>
    productLineId !== null && cardProductGames.includes(unitKey.split(":")[1]!) ? [{ unitKey, productLineId }] : [],
  ),
);

const cardProduct = z.strictObject({
  productId: providerIdentifier,
  productName: providerLabel,
  number: providerLabel.optional(),
  rarityName: providerLabel.optional(),
});

const post = z
  .strictObject({
    contractVersion: z.literal(1),
    kind: z.literal("card-products"),
    observedAt: z.iso.datetime({ precision: 3 }),
    productLineId: providerIdentifier,
    setId: providerIdentifier,
    setName: providerLabel,
    products: z.array(cardProduct).min(1).max(tcgplayerCardProductObservationLimits.maxProducts),
  })
  .refine(({ products }) => new Set(products.map(({ productId }) => productId)).size === products.length);

export type TcgplayerCardProduct = z.infer<typeof cardProduct>;
export type TcgplayerCardProductObservationPost = z.infer<typeof post>;

export function parseTcgplayerCardProductObservationPost(value: unknown): TcgplayerCardProductObservationPost | null {
  const result = post.safeParse(value);
  return result.success ? result.data : null;
}
