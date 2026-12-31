import speciesNames from "./pokemon-species-names.json" with { type: "json" };

/** Recorded with each name, so names made by an older rule can be found. */
export const POKEMON_CARD_ENGLISH_NAME_RULE = "species-card-name-v1";

/** What a card's name adds to its species' name. The words are the same on Japanese and English cards. */
const nameSuffixes: ReadonlySet<string> = new Set(["ex", "EX", "GX", "V", "VMAX", "VSTAR", "V-UNION", "BREAK"]);

type PokemonSpecies = Readonly<{ japanese: string; english: string }>;

/** Full-width letters, digits and colons are written both ways, as in ポリゴンＺ and ポリゴンZ. */
const comparable = (name: string) => name.normalize("NFKC").trim();

const speciesByNumber: ReadonlyMap<number, PokemonSpecies> = new Map(
  (speciesNames.species as unknown as readonly (readonly [number, string, string])[]).map(
    ([number, japanese, english]) => [
      number,
      // English cards in the catalog are written with a straight apostrophe.
      { japanese: comparable(japanese), english: english.replaceAll("’", "'") },
    ],
  ),
);

export type PokemonCardEnglishName = Readonly<{ text: string; dexId: number; suffix: string | null }>;

/**
 * The English name of a Japanese Pokemon card, only when the card's own facts settle it: one Pokedex
 * number, and a name that is exactly that species' Japanese name, alone or with a known suffix.
 *
 * The number alone does not settle it. Regional forms, Mega and Rotom forms, and cards that name an
 * owner carry the plain species' number. Their names say more than the species does, so they get none.
 */
export function pokemonCardEnglishName(card: unknown): PokemonCardEnglishName | null {
  if (typeof card !== "object" || card === null) return null;
  const { category, name, dexId } = card as Readonly<Record<string, unknown>>;
  if (typeof category !== "string" || category.trim().toLowerCase() !== "pokemon") return null;
  if (typeof name !== "string" || !Array.isArray(dexId) || dexId.length !== 1) return null;
  const number: unknown = dexId[0];
  const species = typeof number === "number" ? speciesByNumber.get(number) : undefined;
  const printed = comparable(name);
  if (!species || !printed.startsWith(species.japanese)) return null;
  const suffix = printed.slice(species.japanese.length).trimStart();
  if (suffix === "") return { text: species.english, dexId: number as number, suffix: null };
  if (!nameSuffixes.has(suffix)) return null;
  return { text: [species.english, suffix].join(" "), dexId: number as number, suffix };
}
