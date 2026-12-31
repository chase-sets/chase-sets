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

/** What a card without a rarity symbol gets as its rarity. */
const noRarityMark = "No rarity mark";

/**
 * ACE SPEC cards numbered within the set's printed count. They carry the ACE SPEC mark, though TCGdex
 * has no rarity for them.
 */
const aceSpecCardNumbers: ReadonlyMap<string, ReadonlySet<number>> = new Map([
  ["SV7", new Set([94, 96, 101])],
  ["SV7a", new Set([52, 56, 64])],
  ["SV8", new Set([95])],
  ["SV8a", new Set([142, 146, 148, 149, 152, 159, 184, 187])],
]);

/**
 * Expansions printed without reverse foils. TCGdex marks one on two Jungle cards, in every language
 * it has, and details the ordinary print as that reverse foil.
 */
const setIdsWithoutReverseFoils: ReadonlySet<string> = new Set([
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

/** Expansions whose reverse foil carries the expansion's logo. TCGdex lists it as a stamped version and marks none. */
const setIdsWithLogoReverseFoils: ReadonlySet<string> = new Set(["ex11", "ex12", "ex13", "ex14", "ex15", "ex16"]);

/**
 * Gallery sets TCGdex lists as sets of their own, with no picture on any card, and where it keeps
 * their pictures: under the main set the gallery was packed with.
 */
const galleryPictureFolders: ReadonlyMap<string, string> = new Map([
  ["swsh4.5sv", "swsh/swsh4.5"],
  ["swsh9tg", "swsh/swsh9"],
  ["swsh10tg", "swsh/swsh10"],
  ["swsh11tg", "swsh/swsh11"],
  ["swsh12tg", "swsh/swsh12"],
  ["swsh12.5gg", "swsh/swsh12.5"],
]);

type CorrectableCard = Readonly<{
  name?: string;
  localId?: string | number;
  rarity?: string;
  set?: Readonly<{ id?: string; cardCount?: Readonly<{ official?: number }> }>;
  variants?: Readonly<Record<string, boolean>>;
  variants_detailed?: readonly Readonly<Record<string, unknown>>[];
  pricing?: Readonly<Record<string, unknown>>;
}>;

type CardFactCorrection = Readonly<{
  name?: string;
  rarity?: string;
}>;

/** Specific TCGdex facts that are wrong for one printed card, not a whole set. */
const cardFactCorrections: ReadonlyMap<string, ReadonlyMap<string, CardFactCorrection>> = new Map([
  [
    "sm2",
    new Map<string, CardFactCorrection>([
      // https://api.tcgdex.net/v2/en/cards/sm2-124
      ["124", { rarity: "Uncommon" }],
      // https://api.tcgdex.net/v2/en/cards/sm2-130
      ["130", { rarity: "Uncommon" }],
    ]),
  ],
  [
    "sm3",
    new Map<string, CardFactCorrection>([
      // https://api.tcgdex.net/v2/en/cards/sm3-116
      ["116", { rarity: "Uncommon" }],
    ]),
  ],
  [
    "xy10",
    new Map<string, CardFactCorrection>([
      // https://api.tcgdex.net/v2/en/cards/xy10-111a
      ["111a", { rarity: "Ultra Rare" }],
    ]),
  ],
  [
    "dp1",
    new Map<string, CardFactCorrection>([
      // https://api.tcgdex.net/v2/en/cards/dp1-120
      ["120", { name: "Empoleon LV.X" }],
      // https://api.tcgdex.net/v2/en/cards/dp1-121
      ["121", { name: "Infernape LV.X" }],
      // https://api.tcgdex.net/v2/en/cards/dp1-122
      ["122", { name: "Torterra LV.X" }],
    ]),
  ],
]);

export function correctTcgdexCard<Card extends CorrectableCard>(card: Card, setId: string): Card {
  const corrected = {
    ...card,
    ...cardFactCorrections.get(setId)?.get(String(card.localId ?? "")),
  } as Card;
  const printed = correctPrintings(corrected, setId);
  if (blackStarPromoSetIds.has(setId)) return { ...printed, rarity: "Promo" };
  if (printed.rarity !== "None") return printed;
  if (isPrintedWithoutRarityMark(card, setId)) return { ...printed, rarity: noRarityMark };
  const { rarity: _unknown, ...unrated } = printed;
  return unrated as Card;
}

/**
 * Whether TCGdex's "None" is a fact about the card. It says so both of cards printed without a rarity
 * symbol, which are numbered within the set's printed count, and of cards whose rarity it does not
 * know, such as secret rares. Those count as cards without a rarity, which can't be published.
 */
function isPrintedWithoutRarityMark(card: CorrectableCard, setId: string): boolean {
  const localId = String(card.localId ?? "");
  const number = /^\d+$/.test(localId) ? Number(localId) : 0;
  const printedCount = card.set?.cardCount?.official ?? 0;
  return number >= 1 && number <= printedCount && !aceSpecCardNumbers.get(setId)?.has(number);
}

function correctPrintings<Card extends CorrectableCard>(card: Card, setId: string): Card {
  const { variants, variants_detailed: details } = card;
  if (variants?.reverse && setIdsWithoutReverseFoils.has(setId)) {
    // The card itself is real, so unless it is a holo the mark stands for the ordinary printing.
    const normal = variants.normal === true || variants.holo !== true;
    return {
      ...card,
      variants: { ...variants, normal, reverse: false },
      variants_detailed: details?.map((detail) => (detail.type === "reverse" ? { ...detail, type: "normal" } : detail)),
    };
  }
  if (setIdsWithLogoReverseFoils.has(setId) && details?.some(isLogoReverseFoil)) {
    return {
      ...card,
      variants: { ...variants, reverse: true },
      variants_detailed: details.map((detail) => {
        if (!isLogoReverseFoil(detail)) return detail;
        const { stamp: _stamp, ...version } = detail;
        return { ...version, type: "reverse" };
      }),
    };
  }

  const sold = soldPrintings(card.pricing);
  if (!sold) return card;
  const onlyOrdinary = !variants?.holo && !variants?.reverse;
  if (onlyOrdinary && details?.length && details.every((detail) => detail.variantId === "generated")) {
    // TCGdex knows no version of this card and filled in an ordinary one, so that mark says nothing.
    return { ...card, variants: { ...variants, ...sold }, variants_detailed: [] };
  }
  if (variants?.normal && !variants.holo && sold.holo && !sold.normal) {
    return {
      ...card,
      variants: { ...variants, normal: false, holo: true },
      variants_detailed: details?.map((detail) => (detail.type === "normal" ? { ...detail, type: "holo" } : detail)),
    };
  }
  return card;
}

/** Where TCGdex has the card's picture, but for its size. The one it names itself always comes first. */
export function tcgdexCardPicture(
  card: Readonly<{ localId: string | number; image?: string }>,
  setId: string,
  languageCode: string,
): string | null {
  if (card.image) return card.image;
  const folder = galleryPictureFolders.get(setId);
  return folder ? `https://assets.tcgdex.net/${languageCode}/${folder}/${card.localId}` : null;
}

const finishes = ["normal", "holo", "reverse"] as const;

/**
 * The finishes a card was printed in only as a special copy, though its ordinary print has another
 * finish: a World Championship deck's copy, a prize pack's, a pre-release's. TCGdex marks such a
 * finish like any other, and names the copy only by its stamp. A card that is stamped in every finish
 * has no ordinary print, so its stamped one is the card. The reverse foil with the set's logo is the
 * set's own reverse foil, and a finish TCGplayer sells is an ordinary print whatever its stamp.
 *
 * `variantKeyOf` is the profile's reading of a finish's name, because one finish goes by several.
 * The answer is in those keys too.
 */
export function specialCopyFinishes(
  card: CorrectableCard,
  variantKeyOf: (finish: string) => string,
): ReadonlySet<string> {
  const versions = (card.variants_detailed ?? [])
    .filter((detail) => (detail.size ?? "standard") === "standard")
    .map((detail) => ({ detail, finish: variantKeyOf(String(detail.type ?? "")) }));
  const isSpecialCopy = ({ detail, finish }: (typeof versions)[number]) =>
    !(finish === variantKeyOf("reverse") && isLogoReverseFoil(detail)) &&
    [detail.stamp ?? []].flat().some((stamp) => stamp !== "1st-edition");
  const ordinary = new Set(versions.filter((version) => !isSpecialCopy(version)).map((version) => version.finish));
  if (ordinary.size === 0) return new Set();
  const sold = soldPrintings(card.pricing);
  return new Set(
    finishes
      .filter((finish) => !sold?.[finish])
      .map(variantKeyOf)
      .filter((finish) => !ordinary.has(finish) && versions.some((version) => version.finish === finish)),
  );
}

function isLogoReverseFoil(detail: Readonly<Record<string, unknown>>): boolean {
  const stamps = [detail.stamp ?? []].flat();
  return stamps.length === 1 && stamps[0] === "set-logo";
}

/** The printings TCGplayer sells of a card, or null when its prices name none or tell editions apart. */
export function soldPrintings(
  pricing: CorrectableCard["pricing"],
): Readonly<Record<"normal" | "holo" | "reverse", boolean>> | null {
  const sections = Object.entries((pricing?.tcgplayer ?? {}) as Record<string, { productId?: unknown } | null>)
    .filter(([, section]) => typeof section === "object" && Boolean(section?.productId))
    .map(([name]) => name);
  if (sections.some((name) => /1st|unlimited/.test(name))) return null;
  const sold = {
    normal: sections.includes("normal"),
    holo: sections.includes("holofoil"),
    reverse: sections.includes("reverse-holofoil"),
  };
  return sold.normal || sold.holo || sold.reverse ? sold : null;
}
