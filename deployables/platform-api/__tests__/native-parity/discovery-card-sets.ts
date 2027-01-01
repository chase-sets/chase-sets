import type { Bench } from "./bench";
import { sides } from "./databases";
import { pikachu } from "./discovery-search";

type Row = readonly [id: string, type: string, name: string, attributes?: unknown, leadsTo?: readonly string[]];
type Card = readonly [id: string, language: string, code: string | null, references: unknown, status?: string];

const [cards, games] = ["cards-pokemon", "cards-magic"];
const path = (ids: readonly string[], title?: string) =>
  `/items/cards/sets?catalogItemIds=${ids.map(encodeURIComponent).join(",")}${
    title === undefined ? "" : `&title=${encodeURIComponent(title)}`
  }`;
const of = (type: string, set: unknown, name: unknown, line: unknown = cards) => [
  { typeKey: "product-line", referenceId: line, referenceLabel: "Line" },
  { typeKey: type, referenceId: set, referenceLabel: name },
  { typeKey: "set", referenceId: "cards-second", referenceLabel: "Never told" },
];

const references: readonly Row[] = [
  [cards, "product-line", "Pok\u00e9mon Trading Card Game"],
  [games, "product-line", "Magic: The Gathering"],
  ["cards-sv", "series", "Scarlet & Violet", {}, [cards]],
  ["cards-svi", "expansion", "Scarlet & Violet", { "card-count": 198, "language-editions": ["en"] }, ["cards-sv"]],
  ["cards-base", "expansion", "Base Set", { "card-count": 102, abbreviation: "BS" }, [cards]],
  ["cards-base2", "expansion", "Base Set 2", { "card-count": 130, abbreviation: " B2 " }, [cards]],
  ["cards-151", "expansion", "151", { "card-count": 165 }, [cards]],
  // One set from two sources, in two languages, and one of its name in another game.
  [
    "cards-pfl",
    "expansion",
    "Phantasmal Flames",
    { "release-date": "2025-11-14", "language-editions": ["en"], "official-set-code": "PFL" },
    [cards],
  ],
  [
    "cards-me02",
    "expansion",
    "PHANTASMAL  Flames!",
    { "card-count": 94, "language-editions": [], "tcgdex-set-id": "me02", "scrydex-set-code": "Pfl" },
    ["cards-me"],
  ],
  ["cards-me", "series", "Mega Evolution", {}, [cards]],
  ["cards-pfl-ja", "set", "Phantasmal Flames", { "card-count": 80, "language-editions": ["ja"] }, [cards]],
  ["cards-pfl-mtg", "set", "Phantasmal Flames", { "card-count": 70, code: "MPF" }, [games]],
  ["cards-pfl-far", "set", "Phantasmal Flames", { "printed-card-count": 60, code: "far" }, ["cards-far-1"]],
  // A game that is four steps away is found, and not one that is five.
  ["cards-far-1", "part", "Far", {}, ["cards-far-2", "cards-pfl-far"]],
  ["cards-far-2", "part", "Far", {}, ["cards-far-3"]],
  ["cards-far-3", "part", "Far", {}, [games]],
  ["cards-farther", "set", "Farther", { "release-date": ["0000-01"] }, ["cards-far-0"]],
  ["cards-far-0", "part", "Far", {}, ["cards-far-1"]],
  ["cards-ja", "expansion", "\u30d0\u30c8\u30eb\u30d1\u30fc\u30c8\u30ca\u30fc\u30ba", { "card-count": 100 }, [cards]],
  ["cards-legends", "set", "Legends", { "printed-card-count": 310, "card-count": 999 }, [games]],
  ["cards-odd", "set", "Od\u00ed d", { "printed-card-count": "310", "card-count": 1.5, code: 5 }, [games]],
  ["cards-listed", "set", "Listed", ["card-count"], []],
  ["cards-signs", "set", "!!", { "card-count": 7 }, [games]],
];

const items: readonly Card[] = [
  ["cards-item-pfl", "en", "pfl", of("expansion", "cards-pfl", "Phantasmal Flames")],
  ["cards-item-ja", "ja", null, of("expansion", "cards-pfl", "phantasmal flames")],
  ["cards-item-mtg", "en", " MPF ", of("set", "nowhere", "Phantasmal Flames", games)],
  ["cards-item-any", "de", "", [{ typeKey: "set", referenceLabel: "Phantasmal Flames" }]],
  ["cards-item-legends", "en", "leg", of("set", "cards-legends", "Legends", games)],
  ["cards-item-odd", "en", null, of("set", "cards-odd", "Odi D", games)],
  ["cards-item-listed", "en", null, of("set", "cards-listed", "listed", null)],
  ["cards-item-farther", "en", null, of("set", "cards-farther", "Farther", games)],
  ["cards-item-unnamed", "en", null, of("set", "cards-legends", null, games)],
  ["cards-item-number", "en", null, of("set", 7, 151)],
  ["cards-item-box", "en", null, []],
  ["cards-item-draft", "en", "bs", of("expansion", "cards-base", "Base Set"), "draft"],
];

const titles = [
  ["1999 Pokemon Base Set 1st Edition Ponyta 60/102 PSA 9", 1],
  ["2000 Pokemon BASE-SET 2 Poliwrath 15/130 Holo", 1],
  ["Base Set 2 or Base Set", 2],
  ["Base Set Base Set 2 Base Set", 2],
  ["2025 Pok\u00e9mon Mega Evolution PHANTASMAL FLAMES Buneary #083", 2],
  ["2025 JP \u30d0\u30c8\u30eb\u30d1\u30fc\u30c8\u30ca\u30fc\u30ba Dudunsparce ex 120/100", 1],
  // A series' name is no one set's, and a number may be the card's.
  ["2023 Pokemon Scarlet & Violet 151 Alakazam ex 201/165", 0],
  ["Legendary Ponyta", 0],
  ["ODI\u0301 D", 1],
  ["!!", 0],
  ["Farther", 1],
  [`${"\u{1f409}".repeat(248)} Legends`, 1],
  [`${"\u{1f409}".repeat(249)} Legends`, 0],
] as const;

type Told = Readonly<{
  items: readonly Readonly<{ set_codes: readonly string[]; set_size: number | null; release_year: number | null }>[];
  title_sets: readonly unknown[];
}>;

export async function cardSets({ compare, at, databases }: Bench) {
  const on = (sql: string, parameters?: unknown[]) =>
    Promise.all(sides.map((side) => databases.on(side, "discovery").query(sql, parameters)));
  const ask = async (name: string, asked: string) => {
    const { native } = await compare.same(name, 200, at(asked, "nobody"));
    return native.status === 200 ? (native.json() as Told) : undefined;
  };
  const expected = (name: string, told: unknown, wanted: unknown) =>
    compare.note(
      name,
      JSON.stringify(told) === JSON.stringify(wanted)
        ? null
        : `is ${JSON.stringify(told)}, not ${JSON.stringify(wanted)}`,
    );

  // Only while they are asked for: the searches of the other phases count what there is.
  for (const [id, type, name, attributes = {}, leadsTo = []] of references)
    await on(
      `INSERT INTO discovery_search_catalog_reference_records
        (reference_record_id, type_key, key, name, attributes, relationships, status)
        VALUES ($1, $2, $1, $3, $4, $5, 'active')`,
      [
        id,
        type,
        name,
        JSON.stringify(attributes),
        JSON.stringify(leadsTo.map((referenceId) => ({ relationshipType: "part-of", referenceId }))),
      ],
    );
  for (const [id, language, code, told, status = "active"] of items)
    await on(
      `INSERT INTO discovery_search_items
        (catalog_item_id, slug, title, status, language_code, set_code, reference_filter_values)
        VALUES ($1, $1, 'Card', $2, $3, $4, $5)`,
      [id, status, language, code, JSON.stringify(told)],
    );
  try {
    const all = items.map(([id]) => id);
    const told = await ask("the sets of cards", path([...all, pikachu, "nothing"]));
    const known = ({ set_codes, set_size, release_year }: Told["items"][number]) => [set_codes, set_size, release_year];
    expected("the sets of cards, and of no draft", told?.items.length, items.length);
    for (const [id, wanted] of [
      ["cards-item-pfl", [["pfl", "me02"], 94, 2025]],
      ["cards-item-ja", [["pfl", "me02"], 94, 2025]],
      ["cards-item-mtg", [["mpf", "far"], 60, null]],
      ["cards-item-legends", [["leg"], 310, null]],
      ["cards-item-unnamed", [[], null, null]],
    ] as const) {
      const one = await ask(`the set of ${id}`, path([id]));
      expected(`what is known of the set of ${id}`, one?.items.map(known), [wanted]);
    }
    for (const [title, count] of titles) {
      const name = `the sets named by ${title.slice(0, 40)} (${title.length})`;
      const told = await ask(name, path(["cards-item-legends"], title));
      expected(`how many are ${name}`, told?.title_sets.length, count);
    }
    await ask("the sets of cards and of a title", path(all, "Phantasmal Flames, Legends and Base Set"));
    await ask(
      "the sets of the same card",
      `${path([" cards-item-pfl", "", "cards-item-pfl\ufeff"])}&title=Legends&title=!`,
    );
    const plenty = (count: number) => Array.from({ length: count }, (_, n) => `cit_${n}`);
    await ask("the sets of as many as may be", path([...plenty(49), "cards-item-pfl", "cit_1"]));
    for (const asked of ["/items/cards/sets", path([]), path([" ", ""], "Legends"), path(plenty(51))])
      await compare.same(`no sets for ${asked.slice(0, 60)}`, 400, at(asked, "nobody"));
    await compare.same("the sets of no text", 500, at(path(["a\0b"]), "nobody"));
    await ask("the sets named by no text", path(["cards-item-pfl"], "Legends\0Portal"));
    await compare.same(
      "a set that leads to nothing that can be read",
      500,
      at(path([pikachu], "The broken"), "nobody"),
    );
  } finally {
    await on("DELETE FROM discovery_search_items WHERE catalog_item_id LIKE 'cards-item-%'");
    await on("DELETE FROM discovery_search_catalog_reference_records WHERE reference_record_id LIKE 'cards-%'");
  }
}
