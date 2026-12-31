// The rarity of a Japanese card, read from the English print of the same artwork. TCGdex gives no
// rarity for many Japanese Scarlet & Violet cards numbered above their set's printed count, and
// English and Japanese prints of one artwork share theirs in these sets.

/**
 * The English sets that reprinted each Japanese set's art rares. Only sets whose Japanese cards lack a
 * rarity are listed. Sword & Shield sets don't belong here: their English art rares are plain "Rare".
 */
const englishSetIds: ReadonlyMap<string, readonly string[]> = new Map([
  ["SV1S", ["sv01"]],
  ["SV1a", ["sv02"]],
  ["SV2D", ["sv02"]],
  ["SV2P", ["sv02"]],
  ["SV3", ["sv03"]],
  ["SV3a", ["sv04"]],
  ["SV4K", ["sv04"]],
  ["SV4M", ["sv04"]],
  ["SV7", ["sv07"]],
  ["SV7a", ["sv07", "sv08"]],
  ["SV8a", ["sv08.5"]],
]);

/** The only rarities taken over. In every pair TCGdex knows both sides of, they are the same in both languages. */
const sharedRarities: ReadonlySet<string> = new Set(["Illustration rare", "Special illustration rare", "Ultra Rare"]);

/** One card of a TCGdex set, whatever its printings. */
export type TcgdexPrint = Readonly<{
  cardId: string;
  setId: string;
  localId: string;
  /** The count printed on the set's cards; art rares are numbered above it. */
  officialCount: number | null;
  totalCount: number | null;
  category: string | null;
  illustrator: string | null;
  rarity: string | null;
  hp: number | null;
  retreat: number | null;
  attacks: readonly Readonly<{ cost?: readonly unknown[]; damage?: string | number | null }>[] | null;
}>;

/** The English sets to look in for a card with this TCGdex key, such as `SV2P-078` or `SV2P-078:reverse`. */
export function englishSetIdsOf(externalKey: string): readonly string[] {
  return englishSetIds.get(externalKey.split("-")[0]!) ?? [];
}

/**
 * The English print that gives this card its rarity, or null when none does for certain: an English
 * set isn't complete, no print matches, or the matching ones have different rarities.
 */
export function englishPrintWithRarity<Print extends TcgdexPrint>(
  card: TcgdexPrint,
  english: readonly Print[],
): Print | null {
  const setIds = englishSetIds.get(card.setId);
  const artwork = card.rarity?.trim() ? null : artworkOf(card);
  // A set that is still being imported could hide a second match of another rarity.
  if (!setIds || !artwork || !setIds.every((setId) => isComplete(english.filter((print) => print.setId === setId))))
    return null;
  const matches = english
    .filter((print) => setIds.includes(print.setId) && artworkOf(print) === artwork)
    .sort((left, right) => (left.cardId < right.cardId ? -1 : 1));
  const [first] = matches;
  return first?.rarity && sharedRarities.has(first.rarity) && matches.every(({ rarity }) => rarity === first.rarity)
    ? first
    : null;
}

function isComplete(prints: readonly TcgdexPrint[]): boolean {
  const total = prints[0]?.totalCount;
  return Boolean(total) && new Set(prints.map(({ cardId }) => cardId)).size >= total!;
}

/** What both languages print alike on one artwork, or null for a card that can't be told by it. */
function artworkOf(card: TcgdexPrint): string | null {
  const illustrator = card.illustrator?.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const aboveCount =
    card.officialCount !== null && /^\d+$/.test(card.localId) && Number(card.localId) > card.officialCount;
  if (card.category !== "Pokemon" || !aboveCount || !illustrator || !card.hp || !card.attacks?.length) return null;
  return JSON.stringify([
    illustrator,
    card.hp,
    card.retreat ?? 0,
    card.attacks.map(({ cost, damage }) => [cost?.length ?? 0, String(damage ?? "").replace(/\D/g, "")]),
  ]);
}
