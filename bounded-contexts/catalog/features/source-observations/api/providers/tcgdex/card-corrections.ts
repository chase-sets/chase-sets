// Facts TCGdex records wrongly for whole sets, corrected before a card becomes an Observation.
// The Observation's source payload keeps what TCGdex sent.

/** The publisher's rarity for every card in these sets is Promo. TCGdex says so for some of them only. */
const blackStarPromoSetIds: ReadonlySet<string> = new Set([
  "basep",
  "np",
  "dpp",
  "hgssp",
  "bwp",
  "xyp",
  "smp",
  "swshp",
  "svp",
  "mep",
]);

/** English expansions printed without reverse foils. TCGdex marks one on two Jungle cards. */
const englishSetIdsWithoutReverseFoils: ReadonlySet<string> = new Set([
  "base1",
  "base2",
  "base3",
  "base4",
  "base5",
  "gym1",
  "gym2",
  "neo1",
  "neo2",
  "neo3",
  "neo4",
]);

export function correctTcgdexCard<
  Card extends Readonly<{ rarity?: string; variants?: Readonly<Record<string, boolean>> }>,
>(input: { card: Card; setId: string; languageCode: string }): Card {
  const { card, setId } = input;
  if (blackStarPromoSetIds.has(setId)) {
    return { ...card, rarity: "Promo" };
  }
  const variants = card.variants;
  if (input.languageCode === "en" && variants?.reverse && englishSetIdsWithoutReverseFoils.has(setId)) {
    // The card itself is real, so with no other finish the mark stands for the ordinary printing.
    const normal = variants.normal === true || variants.holo !== true;
    return { ...card, variants: { ...variants, normal, reverse: false } };
  }
  return card;
}
