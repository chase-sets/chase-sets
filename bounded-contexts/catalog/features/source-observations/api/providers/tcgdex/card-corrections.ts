import pokemonTcgDataCards from "./pokemon-tcg-data-pictures.json" with { type: "json" };
import { isPrintPicture } from "./print-pictures";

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
 * The rarity of Japanese cards TCGdex has none for, by set and card number, in the words TCGdex uses for the
 * same printed mark. It only fills a gap: a rarity TCGdex states always stands.
 *
 * Source: the mark the shop https://yuyu-tei.jp lists each card under: AR, SR, SAR, UR, HR, CHR, CSR, RRR, K
 * (Radiant) and ACE. https://limitlesstcg.com agrees on every card its lists show; they leave out the ACE SPEC
 * cards and `SV4K` 95 and `SV4M` 95.
 */
const japaneseRarities: ReadonlyMap<string, ReadonlyMap<number, string>> = new Map(
  (
    [
      [
        "S9",
        { "Triple Rare": "13 15 50 84", "Ultra Rare": "101-116", "Hyper rare": "117-124", "Secret Rare": "125-127" },
      ],
      [
        "S9a",
        {
          "Radiant Rare": "11 26 43",
          "Triple Rare": "29 45 53",
          "Character Rare": "68-73",
          "Ultra Rare": "74-82",
          "Character Super Rare": "83-84",
          "Hyper rare": "85-90",
          "Secret Rare": "91-93",
        },
      ],
      [
        "S12",
        { "Triple Rare": "34 36 77 80", "Ultra Rare": "99-114", "Hyper rare": "115-122", "Secret Rare": "123-125" },
      ],
      ["SV1S", modernSecrets("79-90", "91-100", "101-105", "106-108")],
      ["SV1a", modernSecrets("74-85", "86-95", "96-100", "101-103")],
      ["SV2D", modernSecrets("72-83", "84-91", "92-96", "97-99")],
      ["SV2P", modernSecrets("72-83", "84-91", "92-96", "97-99")],
      ["SV3", modernSecrets("109-120", "121-132", "133-138", "139-141")],
      ["SV3a", modernSecrets("63-74", "75-84", "85-89", "90-92")],
      ["SV4K", modernSecrets("67-78", "79-87", "88-92", "93-95")],
      ["SV4M", modernSecrets("67-78", "79-87", "88-92", "93-95")],
      ["SV5a", { ...modernSecrets("67-78", "79-88", "89-93", "94-96"), "ACE SPEC Rare": "53 55 59" }],
      ["SV7", { ...modernSecrets("103-114", "115-126", "127-132", "133-135"), "ACE SPEC Rare": "94 96 101" }],
      ["SV7a", { ...modernSecrets("65-76", "77-86", "87-91", "92-94"), "ACE SPEC Rare": "52 56 64" }],
      ["SV8", { "ACE SPEC Rare": "95" }],
      [
        "SV8a",
        { ...modernSecrets("", "188-199", "200-232", "233-237"), "ACE SPEC Rare": "142 146 148 149 152 159 184 187" },
      ],
    ] as const
  ).map(([setId, rarities]) => [
    setId,
    new Map(
      Object.entries(rarities).flatMap(([rarity, numbers]) => numbersIn(numbers).map((number) => [number, rarity])),
    ),
  ]),
);

/** The rarities of a Scarlet & Violet set's secret cards, printed AR, SR, SAR and UR. */
function modernSecrets(ar: string, sr: string, sar: string, ur: string) {
  return { "Illustration rare": ar, "Ultra Rare": sr, "Special illustration rare": sar, "Hyper rare": ur };
}

/** The numbers in a list such as `13 15 101-116`. */
function numbersIn(list: string): readonly number[] {
  return list
    .split(" ")
    .filter(Boolean)
    .flatMap((part) => {
      const [first, last = first] = part.split("-").map(Number) as [number, number?];
      return Array.from({ length: last - first + 1 }, (_, index) => first + index);
    });
}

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

/** Expansions whose reverse foil TCGdex lists as a stamped version and marks nowhere. */
const setIdsWithLogoReverseFoils: ReadonlySet<string> = new Set(["ex11", "ex12", "ex13", "ex14", "ex15", "ex16"]);

/**
 * Expansions whose reverse foils all look the same way, where TCGdex's API says so as a stamp or not at all:
 * the set's logo in EX Team Rocket Returns to EX Power Keepers, fireworks in Legendary Collection. In `swsh1` it
 * names a Quick Ball pattern of two Quick Ball cards, which is no parallel of its own.
 */
const reverseFoilLookBySet: ReadonlyMap<string, "set-logo" | "firework" | null> = new Map([
  ...["ex7", "ex8", "ex9", "ex10", "ex11", "ex12", "ex13", "ex14", "ex15", "ex16"].map(
    (setId) => [setId, "set-logo"] as const,
  ),
  ["lc", "firework"] as const,
  ["swsh1", null] as const,
]);

/**
 * The name of Base Set's last print here. Its cards have 1999-2000 in the copyright line. TCGdex calls it by a
 * word that it also has for cards of Fossil, which are no print of their own: they share their products with the
 * Unlimited ones.
 */
export const baseSetLastPrint = "1999-2000";

function withLastPrint(card: CorrectableCard): Partial<CorrectableCard> {
  if (!card.variants_detailed) return {};
  return {
    variants_detailed: card.variants_detailed.map((detail) =>
      detail.subtype === "1999-2000-copyright" ? { ...detail, subtype: baseSetLastPrint } : detail,
    ),
  };
}

type GalleryRarities = readonly (readonly [lastNumber: number, rarity: string])[];

const trainerGalleryRarities = (lastHolo: number, lastV: number): GalleryRarities => [
  [lastHolo, "Trainer Gallery Holo Rare"],
  [lastV, "Trainer Gallery Holo Rare V or VMAX"],
  [28, "Trainer Gallery Ultra Rare"],
  [30, "Trainer Gallery Secret Rare"],
];

/**
 * The rarities of the galleries' own cards, by the last number of each. TCGdex has the main set's words for
 * them. The Galarian Gallery's names are those of the legend in the player's guide of the Crown Zenith Elite
 * Trainer Box. The Trainer Galleries' names and all numbers are those of the sets' lists on Bulbapedia, such as
 * https://bulbapedia.bulbagarden.net/wiki/Crown_Zenith_(TCG), but for `swsh10tg`, whose numbers follow from the
 * cards: V and VMAX, then Supporters, then the two golden ones. Only English names are known.
 */
const galleryRarities = new Map<string, GalleryRarities>([
  ["swsh9tg", trainerGalleryRarities(12, 23)],
  ["swsh10tg", trainerGalleryRarities(12, 23)],
  ["swsh11tg", trainerGalleryRarities(11, 22)],
  ["swsh12tg", trainerGalleryRarities(11, 22)],
  [
    "swsh12.5gg",
    [
      [34, "Galarian Gallery Holo Rare"],
      [66, "Galarian Gallery Ultra Rare"],
      [70, "Galarian Gallery Secret Rare"],
    ],
  ],
]);

function galleryRarity(card: CorrectableCard, setId: string): string | undefined {
  const number = Number(/^(?:TG|GG)(\d+)$/.exec(String(card.localId ?? ""))?.[1] ?? 0);
  return number > 0 ? galleryRarities.get(setId)?.find(([last]) => number <= last)?.[1] : undefined;
}

/**
 * Sets with cards whose picture TCGdex has but does not name, and where it keeps them. A gallery's are
 * under the main set it was packed with. Those of `sm3.5` and `sm7.5` are in a folder named without the dot.
 * Those of the promos and of the Japanese sets are in the set's own folder. Some numbers have none: TCGdex answers 404 for the others, and such a card is promoted without a picture. The
 * address has the card's own language, so a set that also exists in Chinese never shows a Japanese card.
 */
const unnamedPictureFolders: ReadonlyMap<string, string> = new Map([
  ["swsh4.5sv", "swsh/swsh4.5"],
  ["swsh9tg", "swsh/swsh9"],
  ["swsh10tg", "swsh/swsh10"],
  ["swsh11tg", "swsh/swsh11"],
  ["swsh12tg", "swsh/swsh12"],
  ["swsh12.5gg", "swsh/swsh12.5"],
  ["sm3.5", "sm/sm35"],
  ["sm7.5", "sm/sm75"],
  ["svp", "sv/svp"],
  ["mep", "me/mep"],
  ["S8b", "S/S8b"],
  ["SM12a", "SM/SM12a"],
  ["S12a", "S/S12a"],
  ["SM8b", "SM/SM8b"],
  ["SV5M", "SV/SV5M"],
  ["SV8", "SV/SV8"],
]);

/** The mark a card gets when nothing tells which finish it was printed in, and the key of its variant. */
const unknownFinishSourceKey = "unknownFinish";
export const unknownFinishVariantKey = "unknown-finish";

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

/**
 * Specific TCGdex facts that are wrong for one printed English card, not a whole set. Other languages
 * share the set and number but have names and rarities of their own.
 */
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

/**
 * Japanese sets that printed each card without a rarity symbol also as a mirror, which is a reverse foil.
 * TCGdex marks none there. Sources: https://bulbapedia.bulbagarden.net/wiki/Tag_All_Stars_(TCG) and
 * https://bulbapedia.bulbagarden.net/wiki/GX_Ultra_Shiny_(TCG), and the shop https://yuyu-tei.jp, which
 * lists a mirror of exactly those cards.
 */
const japaneseMirrorSetIds: ReadonlySet<string> = new Set(["SM8b", "SM12a"]);

/** TCGdex has the rarity and the finish of these two neighbours in `SM12a` the wrong way round. */
const japaneseCardCorrections: ReadonlyMap<string, Readonly<{ rarity: string; finish: "normal" | "holo" }>> = new Map([
  ["SM12a-11", { rarity: "Rare Holo", finish: "holo" }],
  ["SM12a-12", { rarity: "None", finish: "normal" }],
]);

/** `setPrintedCount` is the printed count the set's own record states, for a card whose record leaves it out. */
export function correctTcgdexCard<Card extends CorrectableCard>(
  stated: Card,
  setId: string,
  languageCode: string,
  setPrintedCount?: number,
): Card {
  const card = withoutSpecialPrints(stated);
  const language = languageCode.toLowerCase();
  const corrected = {
    ...card,
    ...(language === "en" ? cardFactCorrections.get(setId)?.get(String(card.localId ?? "")) : {}),
    ...(language === "en" && setId === "base1" ? withLastPrint(card) : {}),
    ...(language === "ja" ? correctJapaneseCard(card, setId) : {}),
  } as Card;
  if (language === "ja" && isMirrored(corrected, setId)) return withMirror(corrected, setId);
  const finished = withReverseFoilLook(correctPrintings(corrected, setId, languageCode, setPrintedCount), setId);
  const printed = language === "en" ? withSpecialPrints(finished, setId) : finished;
  if (blackStarPromoSetIds.has(setId)) return { ...printed, rarity: "Promo" };
  const ofGallery = language === "en" ? galleryRarity(card, setId) : undefined;
  if (ofGallery) return { ...printed, rarity: ofGallery };
  if (printed.rarity && printed.rarity !== "None") return printed;
  const listed = languageCode.toLowerCase() === "ja" ? japaneseRarities.get(setId)?.get(cardNumber(card)) : undefined;
  if (listed) return { ...printed, rarity: listed };
  if (printed.rarity !== "None") return printed;
  if (isPrintedWithoutRarityMark(card, setId)) return { ...printed, rarity: noRarityMark };
  const { rarity: _unknown, ...unrated } = printed;
  return unrated as Card;
}

function isMirrored(card: CorrectableCard, setId: string): boolean {
  return japaneseMirrorSetIds.has(setId) && card.rarity === "None" && isPrintedWithoutRarityMark(card, setId);
}

/**
 * The card in its ordinary print and its mirror. Both are known, so TCGdex's marks don't count: without an
 * ordinary one the mirror would become the card itself.
 */
function withMirror<Card extends CorrectableCard>(card: Card, setId: string): Card {
  const holo = japaneseHoloNumbers.get(setId)?.has(cardNumber(card)) === true;
  return {
    ...card,
    rarity: noRarityMark,
    variants: { ...card.variants, normal: !holo, holo, reverse: true },
    variants_detailed: card.variants_detailed?.map((detail) =>
      holo && detail.type === "normal" ? { ...detail, type: "holo" } : detail,
    ),
  };
}

function correctJapaneseCard(card: CorrectableCard, setId: string): Partial<CorrectableCard> {
  const correction = japaneseCardCorrections.get(`${setId}-${cardNumber(card)}`);
  if (!correction) return {};
  const { rarity, finish } = correction;
  return {
    rarity,
    variants: { ...card.variants, normal: finish === "normal", holo: finish === "holo" },
    variants_detailed: card.variants_detailed?.map((detail) => ({ ...detail, type: finish })),
  };
}

/**
 * Whether TCGdex's "None" is a fact about the card. It says so both of cards printed without a rarity
 * symbol, which are numbered within the set's printed count, and of cards whose rarity it does not
 * know, such as secret rares. Those count as cards without a rarity, which can't be published.
 */
function isPrintedWithoutRarityMark(card: CorrectableCard, setId: string): boolean {
  const number = cardNumber(card);
  return number >= 1 && number <= printedCount(card) && !aceSpecCardNumbers.get(setId)?.has(number);
}

/** The number a card is printed with, or 0 when it isn't a plain number. */
function cardNumber(card: CorrectableCard): number {
  const localId = String(card.localId ?? "");
  return /^\d+$/.test(localId) ? Number(localId) : 0;
}

function printedCount(card: CorrectableCard): number {
  return card.set?.cardCount?.official ?? 0;
}

function correctPrintings<Card extends CorrectableCard>(
  card: Card,
  setId: string,
  languageCode: string,
  setPrintedCount: number | undefined,
): Card {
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

  if (foilRadiantCollectionNumbers.has(`${setId}-${card.localId}`) && variants?.normal && !variants.holo) {
    return {
      ...card,
      variants: { ...variants, normal: false, holo: true },
      variants_detailed: details?.map((detail) => (detail.type === "normal" ? { ...detail, type: "holo" } : detail)),
    };
  }

  const sold = soldPrintings(card.pricing);
  if (
    !sold &&
    variants?.normal &&
    !variants.holo &&
    languageCode.toLowerCase() === "ja" &&
    japaneseHoloNumbers.get(setId)?.has(cardNumber(card))
  ) {
    return {
      ...card,
      variants: { ...variants, normal: false, holo: true },
      variants_detailed: details?.map((detail) => (detail.type === "normal" ? { ...detail, type: "holo" } : detail)),
    };
  }
  const asianPrint =
    sold || !variants?.normal || variants.holo
      ? null
      : asianPrintMarkedOrdinary(card, setId, languageCode, setPrintedCount);
  if (asianPrint) {
    return {
      ...card,
      variants: { ...variants, normal: false, reverse: false, ...asianPrint },
      variants_detailed:
        asianPrint === foilPrint
          ? details
              ?.filter((detail) => detail.type === "normal" && detail.variantId !== "generated")
              .map((detail) => ({ ...detail, type: "holo" }))
          : [],
    };
  }
  const onlyOrdinary = !variants?.holo && !variants?.reverse;
  if (onlyOrdinary && details?.length && details.every((detail) => detail.variantId === "generated")) {
    // TCGdex knows no version of this card and filled in an ordinary one, so that mark says nothing.
    const printed: Readonly<Record<string, boolean>> =
      sold ?? (isPricedByEdition(card.pricing) ? ordinaryPrint : printedFinishes(card, setId));
    if (printed === ordinaryPrint) return card;
    return { ...card, variants: { ...variants, normal: false, ...printed }, variants_detailed: [] };
  }
  if (!sold) return card;
  if (variants?.normal && !variants.holo && sold.holo && !sold.normal) {
    return {
      ...card,
      variants: { ...variants, normal: false, holo: true },
      variants_detailed: details?.map((detail) => (detail.type === "normal" ? { ...detail, type: "holo" } : detail)),
    };
  }
  return card;
}

const ordinaryPrint: Readonly<Record<string, boolean>> = { normal: true };
const foilPrint = { holo: true };
/** Not one of TCGdex's own marks: it becomes a variant of its own, which can't be promoted as it is. */
const unknownPrint = { [unknownFinishSourceKey]: true };

/** Rarities that are only printed as foils. */
const foilRarities: ReadonlySet<string> = new Set(["Ultra Rare", "Secret Rare", "Shiny rare"]);

/** Cards whose name or rarity doesn't tell their finish, or tells the wrong one, by the finish they were printed in. */
const knownPrints: ReadonlyMap<string, Readonly<Record<string, boolean>>> = new Map(
  (
    [
      [ordinaryPrint, "xy12", "109"],
      [ordinaryPrint, "sm115", "51 52 56"],
      [ordinaryPrint, "xyp", "XY33 XY91 XY99 XY105 XY159 XY169 XY172 XY177 XY199 XY201 XY211"],
      [ordinaryPrint, "bwp", "BW14 BW15 BW16 BW28 BW35 BW50 BW54 BW55 BW65 BW68 BW69 BW95 BW101"],
      [unknownPrint, "xyp", "XY67a XY176 XY177a XY202"],
      [unknownPrint, "bwp", "BW41 BW42 BW52 BW77 BW78"],
      [foilPrint, "xy4", "97 98"],
      [{ holo: true, reverse: true }, "sm115", "55 63"],
      [{ holo: true, reverse: true }, "sm7", "145"],
      [{ holo: true, reverse: true }, "sm7.5", "58"],
      [{ holo: true, reverse: true }, "sm9", "133 140"],
      [{ holo: true, reverse: true }, "sm10", "184"],
    ] as const
  ).flatMap(([print, setId, numbers]) => numbers.split(" ").map((number) => [`${setId}-${number}`, print] as const)),
);

/** Promo sets whose other cards are all foils. */
const foilPromoSetIds: ReadonlySet<string> = new Set(["xyp", "bwp"]);

/** Cards of the Radiant Collection in Legendary Treasures that TCGdex lists as ordinary. */
const foilRadiantCollectionNumbers: ReadonlySet<string> = new Set(
  [4, 5, 7, 10, 11, 13, 14, 15, 16, 17, 20, 21, 24, 25].map((number) => `bw11-RC${number}`),
);

/**
 * The finishes of a card TCGdex knows no version of and TCGplayer's prices don't tell either. A common
 * or uncommon card has an ordinary print, and Pokemon-EX, Pokemon-GX, Prism Star and secret cards only
 * foils. Nothing tells the finish of any other card, nor of a reprint whose number ends in a letter.
 */
function printedFinishes(card: CorrectableCard, setId: string): Readonly<Record<string, boolean>> {
  const number = String(card.localId ?? "");
  const known = knownPrints.get(`${setId}-${number}`);
  if (known) return known;
  const name = card.name ?? "";
  if (/-(?:EX|GX)$/.test(name) || name.includes("\u25c7") || foilPromoSetIds.has(setId)) return foilPrint;
  if (blackStarPromoSetIds.has(setId) || !/\d$/.test(number)) return unknownPrint;
  if (foilRarities.has(card.rarity ?? "")) return foilPrint;
  return card.rarity === "Common" || card.rarity === "Uncommon" ? ordinaryPrint : unknownPrint;
}

/**
 * Japanese cards whose ordinary print is a holo though TCGdex marks it as normal. A reverse foil they also
 * have stays. Most are in sets whose plain cards carry no rarity mark, so nothing in TCGdex's record tells.
 * Source: the finish the shop https://yuyu-tei.jp lists per card, which agrees with TCGdex in all 42 cases of
 * `SV4a`, where TCGdex knows it. For `E1`: the cards Bulbapedia lists as Rare Holo.
 */
const japaneseHoloNumbers: ReadonlyMap<string, ReadonlySet<number>> = new Map(
  [
    ["E1", "101 103 112 117 126"],
    ["SM8b", "9 14 17 21 30 34 37 38 48 50 56 57 62 68 73 74 75 80 81 83 85 89 93 94 97 101 102 109 110"],
    ["SM12a", "6 14 15 20 22 31 34 35 43 44 50 54 55 57 64 66 69 71 74 75 76 79 80 81 88 90 93 112"],
    ["S8b", "3 6 13 14 17 26 31 35 38 40 42 48 50 53 63 68 69 79 87 103 106 108 111 113 114 124 126 129 154 158"],
    ["S12a", "8 18 31 32 44 48 49 52 59 60 63 70 73 77 79 83 91 96 99 106 114 117 119 122 123 146 149 155 159 161"],
    [
      "SV8a",
      "5 12 15 18 21 24 25 30 34 38 48 51 53 55 59 66 70 72 75 76 77 79 80 84 85 89 90 97 98 99 100 111 113 115 122 123 128 130 135",
    ],
    ["M2a", "10 14 16 19 20 26 34 43 54 55 59 66 74 78 81 86 97 103 104 118 120 127 128 129 136 138 142 144"],
  ].map(([setId, numbers]) => [setId!, new Set(numbers!.split(" ").map(Number))] as const),
);

/** The Asian Scarlet & Violet and Mega Evolution sets. The English ones are written in small letters. */
const asianModernSetId = /^(?:SV|M)[\dA-Z-]/;

/** Asian promo sets. TCGdex marks every card in them as ordinary, foils too. */
const asianPromoSetIds: ReadonlySet<string> = new Set(["S-P", "SV-P", "M-P"]);

/**
 * Asian sets where TCGdex lacks the rarity of ACE SPEC cards or of the cards numbered above the
 * printed count, and marks those as ordinary. In Japanese both are foils: TCGdex has them as foils in
 * every other Scarlet & Violet expansion. https://bulbapedia.bulbagarden.net/wiki/Holofoil_(TCG) says
 * most cards of Rare rarity and higher are foils.
 */
const setIdsWithFoilsMarkedOrdinary: ReadonlySet<string> = new Set(["SV7", "SV7a", "SV8", "SV8a"]);

/**
 * The finish of an unpriced card from an Asian set that TCGdex marks as ordinary though it can't be
 * relied on, or null when the mark stands.
 */
function asianPrintMarkedOrdinary(
  card: CorrectableCard,
  setId: string,
  languageCode: string,
  setPrintedCount: number | undefined,
): Readonly<Record<string, boolean>> | null {
  if (asianPromoSetIds.has(setId)) return unknownPrint;
  if (!asianModernSetId.test(setId)) return null;
  const number = cardNumber(card);
  const count = printedCount(card) || (setPrintedCount ?? 0);
  const isSecret = count > 0 && number > count;
  if (isSecret || aceSpecCardNumbers.get(setId)?.has(number)) {
    return languageCode.toLowerCase() === "ja" && setIdsWithFoilsMarkedOrdinary.has(setId) ? foilPrint : unknownPrint;
  }
  return /ex$/.test(card.name ?? "") ? unknownPrint : null;
}

const pokemonTcgDataPictures = "https://images.pokemontcg.io/";
const pokemonTcgDataSets = new Map<string, readonly Readonly<{ number: string; name: string; file: string }>[]>(
  Object.entries(pokemonTcgDataCards),
);

/**
 * The picture of an English card TCGdex has none of and pokemon-tcg-data has. Each card of the list was matched by
 * set and number on 2027-01-01 and its name compared. Under another name it is not the card that was compared.
 */
function pokemonTcgDataPicture(
  card: Readonly<{ localId: string | number; name?: string }>,
  setId: string,
  languageCode: string,
): string | null {
  if (languageCode.toLowerCase() !== "en") return null;
  const listed = pokemonTcgDataSets.get(setId)?.find(({ number }) => number === String(card.localId));
  return listed && listed.name === card.name ? `${pokemonTcgDataPictures}${listed.file}` : null;
}

/** Whether the picture is pokemon-tcg-data's. That project has ended, so its host may stop answering. */
export function isPokemonTcgDataPicture(imageBaseUrl: string | null | undefined): boolean {
  return imageBaseUrl?.startsWith(pokemonTcgDataPictures) === true;
}

/** The address of the file: TCGdex has each picture in several sizes, and elsewhere the address is the file's own. */
export function tcgdexPictureFile(imageBaseUrl: string, sizeAtTcgdex: string): string {
  const isFile = isPokemonTcgDataPicture(imageBaseUrl) || isPrintPicture(imageBaseUrl);
  return isFile ? imageBaseUrl : `${imageBaseUrl}/${sizeAtTcgdex}`;
}

/** Where the card's picture is, but for its size at TCGdex. The one TCGdex names itself always comes first. */
export function tcgdexCardPicture(
  card: Readonly<{ localId: string | number; name?: string; image?: string }>,
  setId: string,
  languageCode: string,
): string | null {
  if (card.image) return card.image;
  const elsewhere = pokemonTcgDataPicture(card, setId, languageCode);
  if (elsewhere) return elsewhere;
  const folder = unnamedPictureFolders.get(setId);
  return folder ? `https://assets.tcgdex.net/${languageCode}/${folder}/${card.localId}` : null;
}

/** Whether Catalog may have worked this address out. Only the record tells: see `isUnnamedTcgdexPicture`. */
export function mayBeUnnamedTcgdexPicture(imageBaseUrl: string | null | undefined): boolean {
  return (
    isPokemonTcgDataPicture(imageBaseUrl) ||
    isPrintPicture(imageBaseUrl) ||
    [...unnamedPictureFolders.values()].some((folder) => imageBaseUrl?.includes(`/${folder}/`))
  );
}

/** Whether Catalog worked this address out, because the record names no picture or not this print's. Then there may be none. */
export function isUnnamedTcgdexPicture(imageBaseUrl: string | null | undefined, sourcePayload: unknown): boolean {
  return (
    mayBeUnnamedTcgdexPicture(imageBaseUrl) &&
    typeof sourcePayload === "object" &&
    sourcePayload !== null &&
    // What is not a card as TCGdex sends one says nothing.
    "localId" in sourcePayload &&
    (isPrintPicture(imageBaseUrl) || !(sourcePayload as { image?: unknown }).image)
  );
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
    [detail.stamp ?? []].flat().some((stamp) => !isFirstEditionStamp(stamp));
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

/** TCGdex writes the stamp "1st-edition", "1st edition" and "1st Edition". A stamp that says more is another one. */
export function isFirstEditionStamp(stamp: unknown): boolean {
  return typeof stamp === "string" && /^1st[ -]edition$/i.test(stamp.trim());
}

/** The card with the look of its set's reverse foils. It changes what they are called and not which there are. */
function withReverseFoilLook<Card extends CorrectableCard>(card: Card, setId: string): Card {
  const look = reverseFoilLookBySet.get(setId);
  if (look === undefined || !card.variants_detailed) return card;
  return {
    ...card,
    variants_detailed: card.variants_detailed.map((detail) => {
      const isOrdinary = detail.type === "reverse" && !detail.subtype && (!detail.size || detail.size === "standard");
      if (!isOrdinary) return detail;
      if (look === null) return detail.foil === "quickball" ? { ...detail, foil: "" } : detail;
      const isPlain = [detail.stamp ?? []].flat().length === 0 || (look === "set-logo" && isLogoReverseFoil(detail));
      if (detail.foil || !isPlain) return detail;
      const { stamp: _stamp, ...version } = detail;
      return { ...version, foil: look };
    }),
  };
}

/**
 * The card with a name for each print that did not come in a booster pack: its stamps in alphabetical order, and
 * then its foil, as in `pre-release+staff` and `gamestop+foil:cosmos`. Which of these names are a variant is up to
 * the profile.
 *
 * Only a card with an ordinary print has special ones, and a foil alone is one only beside a normal print or a
 * plain holo: a card with no other finish than a holo and its reverse foil came in packs as that holo. In a promo
 * or POP series each card is the print it is.
 * Two finishes under one name are not told apart by it, so neither gets it.
 */
function withSpecialPrints<Card extends CorrectableCard>(card: Card, setId: string): Card {
  const details = card.variants_detailed ?? [];
  if (blackStarPromoSetIds.has(setId) || /^pop\d+$/.test(setId) || !details.some(isOrdinaryPrint)) return card;
  const isInPacks = details.some(
    (detail) =>
      isOrdinaryPrint(detail) && isNoSubtype(detail.subtype) && ["normal", "holo"].some((of) => of === detail.type),
  );
  const names = details.map((detail) => {
    const name = specialPrintName(detail);
    if (name) return name.startsWith("foil:") && !isInPacks ? null : name;
    return isInPacks ? errorPrintName(detail, setId, cardNumber(card)) : null;
  });
  return {
    ...card,
    variants_detailed: details.map((detail, index) => {
      const name = names[index];
      return name && names.filter((other) => other === name).length === 1 ? { ...detail, specialPrint: name } : detail;
    }),
  };
}

/** Match the checked English printing, not another card with a similar error or a different stamp. */
function errorPrintName(detail: Readonly<Record<string, unknown>>, set: string, number: number): string | null {
  if ((detail.size ?? "standard") !== "standard" || detail.foil) return null;
  const stamps = [detail.stamp ?? []].flat();
  if (set === "base1" && number === 58 && detail.type === "normal" && detail.subtype === "shadowless-red-cheek") {
    return stamps.length === 1 && isFirstEditionStamp(stamps[0]) ? "error-red-cheeks-1st-edition" : null;
  }
  if (stamps.length || detail.type !== "holo") return null;
  if (set === "base2" && number >= 1 && number <= 16 && detail.subtype === "missing-expansion-symbol")
    return "error-no-symbol";
  if (set === "base3" && number === 15 && detail.subtype === "evolution-box-error") return "error-holo-cutout";
  // TCGdex calls both copies of card 5 holo. The non-holo card 22 is a different card.
  if (set === "base5" && number === 5 && detail.subtype === "no-holo-error") return "error-no-holo";
  return null;
}

/** The name is ours, so one that TCGdex states says nothing. */
function withoutSpecialPrints<Card extends CorrectableCard>(card: Card): Card {
  const details = card.variants_detailed;
  const isStated = (detail: unknown) => typeof detail === "object" && detail !== null && "specialPrint" in detail;
  if (!details?.some(isStated)) return card;
  const withoutName = ({ specialPrint: _stated, ...detail }: (typeof details)[number]) => detail;
  return { ...card, variants_detailed: details.map((detail) => (isStated(detail) ? withoutName(detail) : detail)) };
}

/** TCGdex's stamps and foils are small words with dashes. Anything else is no name we know. */
const printWord = /^[a-z0-9-]+$/;

function specialStamps(detail: Readonly<Record<string, unknown>>): readonly string[] {
  return [detail.stamp ?? []]
    .flat()
    .filter((stamp): stamp is string => typeof stamp === "string" && stamp.trim() !== "" && !isFirstEditionStamp(stamp))
    .map((stamp) => stamp.trim());
}

function isOrdinaryPrint(detail: Readonly<Record<string, unknown>>): boolean {
  return (
    (detail.size ?? "standard") === "standard" &&
    specialStamps(detail).length === 0 &&
    (!detail.foil || detail.type === "reverse")
  );
}

function isNoSubtype(subtype: unknown): boolean {
  return [null, "", "unlimited"].some((of) => of === (subtype ?? null));
}

function specialPrintName(detail: Readonly<Record<string, unknown>>): string | null {
  const { size, subtype, type } = detail;
  const foil = detail.foil ?? "";
  const isPlain = (size ?? "standard") === "standard" && isNoSubtype(subtype);
  const isFoilAlone = type === "holo" && foil !== "" && [detail.stamp ?? []].flat().length === 0;
  const stamps = [...specialStamps(detail)].sort();
  if (!isPlain || (stamps.length === 0 && !isFoilAlone) || typeof foil !== "string") return null;
  if (![...stamps, ...(foil ? [foil] : [])].every((word) => printWord.test(word))) return null;
  return [...stamps, ...(foil ? [`foil:${foil}`] : [])].join("+");
}

function isLogoReverseFoil(detail: Readonly<Record<string, unknown>>): boolean {
  const stamps = [detail.stamp ?? []].flat();
  return stamps.length === 1 && stamps[0] === "set-logo";
}

function tcgplayerSections(pricing: CorrectableCard["pricing"]): readonly string[] {
  return Object.entries((pricing?.tcgplayer ?? {}) as Record<string, { productId?: unknown } | null>)
    .filter(([, section]) => typeof section === "object" && Boolean(section?.productId))
    .map(([name]) => name);
}

function isPricedByEdition(pricing: CorrectableCard["pricing"]): boolean {
  return tcgplayerSections(pricing).some((name) => /1st|unlimited/.test(name));
}

/** The printings TCGplayer sells of a card, or null when its prices name none or tell editions apart. */
export function soldPrintings(
  pricing: CorrectableCard["pricing"],
): Readonly<Record<"normal" | "holo" | "reverse", boolean>> | null {
  if (isPricedByEdition(pricing)) return null;
  const sections = tcgplayerSections(pricing);
  const sold = {
    normal: sections.includes("normal"),
    holo: sections.includes("holofoil"),
    reverse: sections.includes("reverse-holofoil"),
  };
  return sold.normal || sold.holo || sold.reverse ? sold : null;
}
