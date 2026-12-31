import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as discoveryModule } from "../../../index";
import { readCardSets } from "./card-sets";

const POKEMON = "ref_pokemon";
const MAGIC = "ref_magic";
const partOf = (referenceId: string) => [{ relationshipType: "part-of", referenceId }];

// One set from two sources, each of which knows a part of it, as Catalog holds them.
const REFERENCES = [
  [POKEMON, "product-line", "Pokémon Trading Card Game", {}, []],
  [MAGIC, "product-line", "Magic: The Gathering", {}, []],
  ["ref_series_sv", "series", "Scarlet & Violet", {}, partOf(POKEMON)],
  [
    "ref_svi",
    "expansion",
    "Scarlet & Violet",
    { "card-count": 198, "language-editions": ["en"] },
    partOf("ref_series_sv"),
  ],
  ["ref_base", "expansion", "Base Set", { "card-count": 102, abbreviation: "BS" }, partOf(POKEMON)],
  ["ref_base2", "expansion", "Base Set 2", { "card-count": 130, abbreviation: "B2" }, partOf(POKEMON)],
  ["ref_151", "expansion", "151", { "card-count": 165 }, partOf(POKEMON)],
  [
    "ref_pfl",
    "expansion",
    "Phantasmal Flames",
    { "release-date": "2025-11-14", "language-editions": ["en"], "official-set-code": "PFL" },
    partOf(POKEMON),
  ],
  [
    "ref_me02",
    "expansion",
    "Phantasmal Flames",
    { "card-count": 94, "language-editions": ["en"], "tcgdex-set-id": "me02" },
    partOf("ref_series_me"),
  ],
  ["ref_series_me", "series", "Mega Evolution", {}, partOf(POKEMON)],
  ["ref_pfl_ja", "expansion", "Phantasmal Flames", { "card-count": 80, "language-editions": ["ja"] }, partOf(POKEMON)],
  [
    "ref_sv9",
    "expansion",
    "バトルパートナーズ",
    { "card-count": 100, "release-date": "2025-01-24", "language-editions": ["ja"], "tcgdex-set-id": "SV9" },
    partOf(POKEMON),
  ],
  ["ref_legends", "set", "Legends", { "printed-card-count": 310, "card-count": 999 }, partOf(MAGIC)],
  ["ref_portal", "set", "Portal", { "card-count": 0 }, partOf(MAGIC)],
] as const;

const ITEMS = [
  ["card_pfl", "en", "pfl", "active", "expansion", "ref_pfl", "Phantasmal Flames", POKEMON],
  ["card_ja", "ja", null, "active", "expansion", "ref_sv9", "バトルパートナーズ", POKEMON],
  ["card_legends", "en", "leg", "active", "set", "ref_legends", "Legends", MAGIC],
  ["card_portal", "en", "por", "active", "set", "ref_portal", "Portal", MAGIC],
  ["card_draft", "en", "bs", "draft", "expansion", "ref_base", "Base Set", POKEMON],
] as const;

describe("the sets of cards, for a title", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const base = process.env.TEST_DATABASE_URL;
    if (!base) throw new Error("TEST_DATABASE_URL is required for the Discovery card set DB lane.");
    const urls = createMultiContextTestDatabaseUrls(base, ["discovery"], "card_sets");
    await ensureMultiContextTestDatabases(base, urls);
    const pools = createMultiContextTestPools(urls);
    pool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, pool);
    for (const [id, type, name, attributes, relationships] of REFERENCES) {
      await pool.query(
        `INSERT INTO discovery_search_catalog_reference_records
           (reference_record_id, type_key, key, name, attributes, relationships, status)
         VALUES ($1, $2, $1, $3, $4::jsonb, $5::jsonb, 'active')`,
        [id, type, name, JSON.stringify(attributes), JSON.stringify(relationships)],
      );
    }
    for (const [id, language, code, status, type, set, name, line] of ITEMS) {
      const references = [
        { typeKey: "product-line", referenceId: line, referenceLabel: "Line" },
        { typeKey: type, referenceId: set, referenceLabel: name },
      ];
      await pool.query(
        `INSERT INTO discovery_search_items
           (catalog_item_id, slug, title, status, language_code, set_code, reference_filter_values)
         VALUES ($1, $1, 'Card', $2, $3, $4, $5::jsonb)`,
        [id, status, language, code, JSON.stringify(references)],
      );
    }
    await pool.query(
      `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status) VALUES ('box', 'box', 'Box', 'active')`,
    );
  }, 120_000);

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  it("puts together what Catalog's sources know of a public card's set, in the card's language", async () => {
    const { items, title_sets } = await readCardSets(pool, [...ITEMS.map(([id]) => id), "box", "missing"], "");
    expect(title_sets).toEqual([]);
    expect(items).toEqual([
      {
        catalog_item_id: "box",
        language_code: "en",
        set_name: null,
        set_codes: [],
        set_size: null,
        release_year: null,
        product_line_id: null,
      },
      {
        catalog_item_id: "card_ja",
        language_code: "ja",
        set_name: "バトルパートナーズ",
        set_codes: ["sv9"],
        set_size: 100,
        release_year: 2025,
        product_line_id: POKEMON,
      },
      expect.objectContaining({ catalog_item_id: "card_legends", set_codes: ["leg"], set_size: 310 }),
      {
        catalog_item_id: "card_pfl",
        language_code: "en",
        set_name: "Phantasmal Flames",
        set_codes: ["pfl", "me02"],
        set_size: 94,
        release_year: 2025,
        product_line_id: POKEMON,
      },
      expect.objectContaining({ catalog_item_id: "card_portal", set_size: null }),
    ]);
  });

  it.each([
    ["1999 Pokemon Base Set 1st Edition Shadowless Ponyta 60/102 PSA 9 Mint", [["Base Set", POKEMON]]],
    ["2000 Pokemon Base Set 2 Poliwrath 15/130 Holo Rare WOTC CGC 10 Gem Mint", [["Base Set 2", POKEMON]]],
    ["2025 Pokémon Mega Evolution PHANTASMAL FLAMES Buneary #083", [["Phantasmal Flames", POKEMON]]],
    ["Fire Imp - CGC 9 MINT - Portal", [["Portal", MAGIC]]],
    ["2025 Pokémon JP バトルパートナーズ Dudunsparce ex 120/100", [["バトルパートナーズ", POKEMON]]],
    // The name of a series is no one set's, and a number may be the card's.
    ["2023 Pokemon Scarlet & Violet 151 Alakazam ex 201/165 SIR CGC Gem Mint 10", []],
    ["Legendary Ponyta 60/102", []],
  ])("names the sets of %j", async (title, expected) => {
    const { title_sets } = await readCardSets(pool, ["card_pfl"], title);
    expect(title_sets.map((set) => [set.name, set.product_line_id])).toEqual(expected);
  });
});
