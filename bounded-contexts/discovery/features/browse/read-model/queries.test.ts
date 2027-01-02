import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { searchDiscoveryItems as searchDiscoveryItemsContract } from "../../search/read-model/queries";

const { loadReferenceRecordMap, searchDiscoveryItems } = vi.hoisted(() => ({
  loadReferenceRecordMap: vi.fn(async () => new Map()),
  searchDiscoveryItems: vi.fn<typeof searchDiscoveryItemsContract>(async () => ({
    items: [],
    facets: [],
    category_counts: [],
    total: 3,
    nextCursor: null,
  })),
}));

vi.mock("../../../support/item-support/reference-records", async (importOriginal) => ({
  ...(await importOriginal()),
  loadReferenceRecordMap,
}));
vi.mock("../../search/read-model/queries", async (importOriginal) => ({
  ...(await importOriginal()),
  searchDiscoveryItems,
}));

import { getDiscoveryBrowseSetPageBySlug } from "./queries";

function queryDbSequence(
  responses: readonly Record<string, unknown>[][],
): PgQueryable & { queries: Array<{ sql: string; values: readonly unknown[] }> } {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  let call = 0;

  return {
    queries,
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values });
      const rows = responses[call] ?? [];
      call += 1;
      return { rows, rowCount: rows.length };
    },
  };
}

describe("getDiscoveryBrowseSetPageBySlug", () => {
  beforeEach(() => {
    loadReferenceRecordMap.mockClear();
    searchDiscoveryItems.mockClear();
    searchDiscoveryItems.mockResolvedValue({
      items: [
        {
          catalog_item_id: "item_foreign_printing",
          slug: "base-set-charizard-foreign-printing",
          language_code: "fr",
          title_i18n: null,
          title: "Charizard (French printing)",
          subtitle_i18n: null,
          subtitle: null,
          display_badges: [],
          card_variant: null,
          description_i18n: null,
          description: "",
          blueprint_id: null,
          blueprint_name: null,
          status: "active",
          category_names: [],
          category_slugs: [],
          tags: [],
          image_urls: [],
          product_asset_sets: [],
          image_fallback: null,
          market_summary: null,
          updated_at: "2026-07-01T00:00:00.000Z",
        },
      ],
      facets: [],
      category_counts: [],
      total: 3,
      nextCursor: null,
    });
  });

  it("resolves by slug or slug redirect, restricted to set-like reference types", async () => {
    const db = queryDbSequence([[]]);

    const result = await getDiscoveryBrowseSetPageBySlug(db, "surging-sparks");

    expect(result).toBeNull();
    expect(db.queries).toHaveLength(1);
    expect(db.queries[0]?.sql).toContain("discovery_search_catalog_reference_records");
    expect(db.queries[0]?.sql).toContain("discovery_slug_redirects");
    expect(db.queries[0]?.sql).toContain("entity_kind = 'reference-record'");
    expect(db.queries[0]?.sql).toContain("record.type_key = ANY($2::text[])");
    expect(db.queries[0]?.values).toEqual(["surging-sparks", ["set", "expansion"]]);
  });

  it("does not resolve a set that has not been published, and issues no further queries", async () => {
    const db = queryDbSequence([
      [
        {
          reference_record_id: "ref_1",
          type_key: "expansion",
          key: "surging-sparks",
          slug: "surging-sparks",
          name: "Surging Sparks",
          attributes: {},
          status: "draft",
          updated_at: "2026-07-01T00:00:00.000Z",
        },
      ],
    ]);

    const result = await getDiscoveryBrowseSetPageBySlug(db, "surging-sparks");

    expect(result).toBeNull();
    expect(db.queries).toHaveLength(1);
  });

  it.each([
    ["number", { "card-count": 102 }, 102],
    ["trimmed digit string", { "card-count": " 102 " }, 102],
    ["one", { "card-count": 1 }, 1],
    ["printed count does not override card count", { "printed-card-count": 100, "card-count": 110 }, 110],
    ["invalid printed count does not override card count", { "printed-card-count": 0, "card-count": 102 }, 102],
    ["printed count does not supply a missing card count", { "printed-card-count": 110 }, null],
    [
      "printed count does not replace an invalid card count",
      { "printed-card-count": 110, "card-count": "invalid" },
      null,
    ],
    ["both candidates invalid", { "printed-card-count": 0, "card-count": "abc" }, null],
    ["unsafe number", { "card-count": Number.MAX_SAFE_INTEGER + 1 }, null],
    ["unsafe string", { "card-count": "9007199254740992" }, null],
    ["invalid card count", { "card-count": 0 }, null],
    ["negative count", { "card-count": -1 }, null],
    ["fractional count", { "card-count": 1.5 }, null],
    ["non-finite count", { "card-count": Number.POSITIVE_INFINITY }, null],
    ["blank string", { "card-count": " " }, null],
    ["nonnumeric string", { "card-count": "abc" }, null],
    ["partly numeric string", { "card-count": "102 cards" }, null],
    ["boolean", { "card-count": true }, null],
    ["array", { "card-count": [102] }, null],
    ["object", { "card-count": { value: 102 } }, null],
    ["missing candidates", {}, null],
    ["null attributes", null, null],
    ["array attributes", [], null],
    ["string attributes", "card-count: 102", null],
  ])("returns the expected reference total for %s", async (_label, attributes, expected) => {
    const db = queryDbSequence([
      [
        {
          reference_record_id: "ref_1",
          type_key: "expansion",
          key: "base-set",
          slug: "base-set",
          name: "Base Set",
          attributes,
          status: "active",
          updated_at: "2026-07-01T00:00:00.000Z",
        },
      ],
    ]);

    const result = await getDiscoveryBrowseSetPageBySlug(db, "base-set");

    expect(result?.reference_card_count).toBe(expected);
    expect(result?.item_count).toBe(3);
    expect(result?.items).toHaveLength(1);
    expect(result?.items[0]?.title).toBe("Charizard (French printing)");
    expect(searchDiscoveryItems.mock.calls[0]?.[1]).not.toHaveProperty("dimensionFilters");
  });

  const baseSet = {
    reference_record_id: "ref_01HZX",
    type_key: "expansion",
    key: "base-set",
    slug: "base-set",
    name: "Base Set",
    attributes: {},
    logo: null,
    symbol: null,
    status: "active",
    updated_at: "2026-07-01T00:00:00.000Z",
  };
  const printings = [
    { value: "1st-edition", label: "1st Edition", items: 102 },
    { value: "red-cheeks", label: "Shadowless - Red Cheeks", items: 1 },
    { value: "shadowless", label: "Shadowless", items: 102 },
    { value: "unlimited", label: "Unlimited", items: 80 },
    { value: "standard", label: "Standard Set", items: 6 },
    { value: "standard-foil", label: "Standard Set Foil", items: 16 },
    { value: "last-print", label: "1999-2000 Print", items: 102 },
  ];

  it("shows the logo and symbol of a set, and neither of one without", async () => {
    const logo = { url: "https://assets.test/logo.webp", width: 640, height: 231 };
    const symbol = { url: "https://assets.test/symbol.webp", width: 256, height: 240 };
    const db = queryDbSequence([[{ ...baseSet, logo, symbol }], []]);
    const pictured = await getDiscoveryBrowseSetPageBySlug(db, "base-set");
    expect(db.queries[0]?.sql).toContain("LEFT JOIN discovery_reference_artwork");
    expect([pictured?.logo, pictured?.symbol]).toEqual([logo, symbol]);

    const bare = await getDiscoveryBrowseSetPageBySlug(queryDbSequence([[baseSet], []]), "base-set");
    expect([bare?.logo, bare?.symbol]).toEqual([null, null]);
  });

  it("gives each edition of a release its own count, and a page of its items alone", async () => {
    const release = await getDiscoveryBrowseSetPageBySlug(queryDbSequence([[baseSet], printings]), "base-set");
    expect(release?.edition).toBeNull();
    expect(release?.editions.map(({ key, name, item_count }) => [key, name, item_count])).toEqual([
      ["1st-edition", "1st Edition", 102],
      ["shadowless", "Shadowless", 102],
      ["unlimited", "Unlimited", 102],
      ["1999-2000", "1999-2000 Print", 102],
      ["error-cards", "Error Cards", 1],
    ]);
    expect(searchDiscoveryItems.mock.calls[0]?.[1]).not.toHaveProperty("fieldFilters");

    const db = queryDbSequence([[baseSet], printings]);
    const page = await getDiscoveryBrowseSetPageBySlug(db, "base-set", "shadowless");
    expect(db.queries[1]?.values).toEqual([["9:expansionref_01hzx"]]);
    expect(page?.edition?.key).toBe("shadowless");
    expect(searchDiscoveryItems.mock.calls[1]?.[1]).toMatchObject({
      fieldFilters: [{ fieldId: "fld_seed_card_variant", value: "shadowless" }],
    });
  });

  it("names the sections of a release, and on the page of one the release it is part of", async () => {
    const record = (reference_record_id: string, slug: string, name: string, items: number) => ({
      reference_record_id,
      slug,
      name,
      items,
    });
    const rows = [
      record("ref_release", "crown-zenith", "Crown Zenith", 0),
      record("ref_gallery", "gallery", "Crown Zenith Galarian Gallery", 70),
      record("ref_dash", "classic", "Crown Zenith - Classic Collection", 25),
      record("ref_colon", "vault", "Crown Zenith: Shiny Vault", 94),
      record("ref_other", "promos", "Crown Zenithal", 2),
    ];
    const sections = [
      { slug: "gallery", name: "Galarian Gallery", item_count: 70 },
      { slug: "classic", name: "Classic Collection", item_count: 25 },
      { slug: "vault", name: "Shiny Vault", item_count: 94 },
      { slug: "promos", name: "Crown Zenithal", item_count: 2 },
    ];
    const release = { ...baseSet, reference_record_id: "ref_release" };
    const page = await getDiscoveryBrowseSetPageBySlug(queryDbSequence([[release], [], rows]), "crown-zenith");
    expect([page?.release, page?.sections]).toEqual([null, sections]);

    loadReferenceRecordMap.mockResolvedValueOnce(
      new Map([
        [
          "ref_gallery",
          {
            referenceId: "ref_gallery",
            typeKey: "expansion",
            relationships: [
              { relationshipType: "part-of", referenceId: "ref_series" },
              { relationshipType: "section-of", referenceId: "ref_release" },
            ],
          },
        ],
      ]),
    );
    const db = queryDbSequence([[{ ...baseSet, reference_record_id: "ref_gallery" }], [], rows]);
    const gallery = await getDiscoveryBrowseSetPageBySlug(db, "gallery");
    expect(db.queries[2]?.values).toEqual(["ref_release", ["set", "expansion"]]);
    expect([gallery?.release, gallery?.sections]).toEqual([{ slug: "crown-zenith", name: "Crown Zenith" }, sections]);
  });

  it("groups errors even without editions and filters to their own items", async () => {
    const rows = [...printings.slice(3, 5), { value: "error-no-symbol", label: "Error - No Symbol", items: 16 }];
    const db = queryDbSequence([[baseSet], rows]);
    const page = await getDiscoveryBrowseSetPageBySlug(db, "base-set", "error-cards");
    expect(page?.editions).toEqual([
      expect.objectContaining({
        key: "error-cards",
        name: "Error Cards",
        item_count: 16,
        field_values: ["error-no-symbol"],
      }),
    ]);
    expect(page?.edition?.key).toBe("error-cards");
  });

  it("keeps the prints that did not come in a booster pack apart, with or without editions", async () => {
    const special = [
      { value: "special-cosmos", label: "Special Print - Cosmos Foil", items: 2 },
      { value: "special-snowflake", label: "Special Print - Snowflake Stamp", items: 1 },
    ];
    const own = ["special-prints", "Special Prints", 3];
    for (const [rows, count] of [
      [printings, 6],
      [printings.slice(3, 5), 1],
    ] as const) {
      const db = queryDbSequence([[baseSet], [...rows, ...special]]);
      const editions = (await getDiscoveryBrowseSetPageBySlug(db, "base-set"))?.editions ?? [];
      expect(editions).toHaveLength(count);
      expect(editions.slice(-1).map(({ key, name, item_count }) => [key, name, item_count])).toEqual([own]);
    }
    const db = queryDbSequence([[baseSet], special]);
    const page = await getDiscoveryBrowseSetPageBySlug(db, "base-set", "special-prints");
    expect(page?.edition?.field_values).toEqual(["special-cosmos", "special-snowflake"]);
  });

  it("has no edition for a release with one alone, and no page for an edition it lacks", async () => {
    const ordinary = printings.slice(3, 5);
    const release = await getDiscoveryBrowseSetPageBySlug(queryDbSequence([[baseSet], ordinary]), "base-set");
    expect(release?.editions).toEqual([]);
    for (const [rows, edition] of [
      [ordinary, "unlimited"],
      [printings, "4th-print"],
    ] as const) {
      expect(await getDiscoveryBrowseSetPageBySlug(queryDbSequence([[baseSet], rows]), "base-set", edition)).toBeNull();
    }
    expect(searchDiscoveryItems).toHaveBeenCalledTimes(1);
  });
});
