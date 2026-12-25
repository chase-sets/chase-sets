import { describe, expect, it } from "vitest";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgQueryResult, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildDiscoveryItemDetailProjectionHandlers } from "../features/item-detail/read-model/projection";
import {
  buildDiscoverySearchItemProjectionHandlers,
  rebuildDiscoverySearchIndex,
} from "../features/search/read-model/projection";
import { similarItemsReaderViewSql } from "../features/search/read-model/similar-items-reader-views";
import {
  discoverySearchReaderViewsInstalledSql,
  discoverySuggestionReaderViewSql,
  lockDiscoverySuggestionReaderViewLifecycleSql,
  lockDiscoverySuggestionReaderViewSql,
} from "../features/search/read-model/suggestion-reader-view";

class DiscoveryProjectionDb implements PgTransactionalPool {
  public readonly searchCatalogItems = new Map<string, Record<string, unknown>>();
  public readonly detailCatalogItems = new Map<string, Record<string, unknown>>();
  public readonly redirectWrites: unknown[][] = [];
  public readonly derivedWrites: string[] = [];
  public readonly searchDisplayBadges: unknown[][] = [];
  public readonly detailDisplayBadges: unknown[][] = [];
  public readonly queries: string[] = [];
  public readonly identityTerms = new Map<string, string[]>();
  public suggestionReaderViewInstalled = false;
  public similarItemsReaderViewInstalled = false;

  constructor() {
    this.addCatalogItem("cat_1", "old-title-cat-1");
  }

  addCatalogItem(catalogItemId: string, slug: string): void {
    this.searchCatalogItems.set(catalogItemId, { ...catalogItemRow(slug), catalog_item_id: catalogItemId });
    this.detailCatalogItems.set(catalogItemId, { ...catalogItemRow(slug), catalog_item_id: catalogItemId });
  }

  async connect() {
    return {
      query: this.query.bind(this),
      release: () => undefined,
    };
  }

  async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    this.queries.push(sql);

    if (sql === discoverySearchReaderViewsInstalledSql) {
      return {
        rows: [
          { suggestions: this.suggestionReaderViewInstalled, similar: this.similarItemsReaderViewInstalled },
        ] as Row[],
      };
    }
    if (
      sql === similarItemsReaderViewSql ||
      sql === discoverySuggestionReaderViewSql ||
      sql === lockDiscoverySuggestionReaderViewLifecycleSql ||
      sql === lockDiscoverySuggestionReaderViewSql
    ) {
      return { rows: [] };
    }

    if (sql.includes("discovery_search_item_identity_terms")) {
      if (sql.startsWith("DELETE FROM")) this.identityTerms.delete(String(values[0]));
      if (sql.includes("INSERT INTO")) this.identityTerms.set(String(values[0]), values[1] as string[]);
      return { rows: [], rowCount: 1 };
    }

    if (
      sql === "BEGIN" ||
      sql === "COMMIT" ||
      sql === "ROLLBACK" ||
      sql.startsWith("DROP TABLE IF EXISTS discovery_search_items_rebuild") ||
      sql.startsWith("CREATE TABLE discovery_search_items_rebuild") ||
      sql.startsWith("LOCK TABLE discovery_search_items") ||
      sql.startsWith("ALTER TABLE discovery_search_items")
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("UPDATE discovery_search_items_rebuild AS shadow")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("SELECT slug FROM discovery_search_catalog_items")) {
      const row = this.searchCatalogItems.get(String(values[0]));
      return { rows: (row ? [{ slug: row.slug }] : []) as Row[], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("SELECT slug FROM discovery_item_detail_catalog_items")) {
      const row = this.detailCatalogItems.get(String(values[0]));
      return { rows: (row ? [{ slug: row.slug }] : []) as Row[], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("UPDATE discovery_search_catalog_items") && sql.includes("title = $5")) {
      this.searchCatalogItems.set(String(values[0]), {
        ...this.searchCatalogItems.get(String(values[0])),
        slug: values[1],
        language_code: values[2],
        title_i18n: JSON.parse(String(values[3])),
        title: values[4],
        subtitle_i18n: values[5] === null ? null : JSON.parse(String(values[5])),
        subtitle: values[6],
        display_badges: JSON.parse(String(values[7])),
        updated_at: values[8],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_search_catalog_items") && sql.includes("description_i18n = $2")) {
      this.searchCatalogItems.set(String(values[0]), {
        ...this.searchCatalogItems.get(String(values[0])),
        description_i18n: JSON.parse(String(values[1])),
        description: values[2],
        updated_at: values[3],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_search_catalog_items") && sql.includes("description_i18n = $1::jsonb")) {
      this.searchCatalogItems.set(String(values[3]), {
        ...this.searchCatalogItems.get(String(values[3])),
        description_i18n: JSON.parse(String(values[0])),
        description: values[1],
        updated_at: values[2],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_item_detail_catalog_items") && sql.includes("title = $5")) {
      this.detailCatalogItems.set(String(values[0]), {
        ...this.detailCatalogItems.get(String(values[0])),
        slug: values[1],
        language_code: values[2],
        title_i18n: JSON.parse(String(values[3])),
        title: values[4],
        subtitle_i18n: values[5] === null ? null : JSON.parse(String(values[5])),
        subtitle: values[6],
        display_badges: JSON.parse(String(values[7])),
        updated_at: values[8],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_item_detail_catalog_items") && sql.includes("description_i18n = $2")) {
      this.detailCatalogItems.set(String(values[0]), {
        ...this.detailCatalogItems.get(String(values[0])),
        description_i18n: JSON.parse(String(values[1])),
        description: values[2],
        updated_at: values[3],
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_item_detail_catalog_items") && sql.includes("description_i18n = $1::jsonb")) {
      this.detailCatalogItems.set(String(values[3]), {
        ...this.detailCatalogItems.get(String(values[3])),
        description_i18n: JSON.parse(String(values[0])),
        description: values[1],
        updated_at: values[2],
      });
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("UPDATE discovery_search_catalog_dimension_options") ||
      sql.includes("UPDATE discovery_item_detail_catalog_dimension_options")
    ) {
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("TRUNCATE discovery_search_items")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("UPDATE discovery_search_items") && sql.includes("lowest_price_amount")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("pg_advisory_xact_lock")) {
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("SELECT catalog_item_id") &&
      sql.includes("FROM discovery_search_catalog_items") &&
      sql.includes("ORDER BY catalog_item_id")
    ) {
      return { rows: [{ catalog_item_id: "cat_1" }] as Row[], rowCount: 1 };
    }

    if (
      sql.includes("SELECT catalog_item_id") &&
      (sql.includes("discovery_search_catalog_items") || sql.includes("discovery_item_detail_catalog_items"))
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (
      sql.includes("SELECT DISTINCT item.catalog_item_id") &&
      (sql.includes("discovery_search_catalog_items") || sql.includes("discovery_item_detail_catalog_items"))
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("INSERT INTO discovery_slug_redirects")) {
      this.redirectWrites.push([...values]);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SELECT * FROM discovery_search_catalog_items")) {
      const row = this.searchCatalogItems.get(String(values[0]));
      return { rows: (row ? [row] : []) as Row[], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("SELECT * FROM discovery_item_detail_catalog_items")) {
      const row = this.detailCatalogItems.get(String(values[0]));
      return { rows: (row ? [row] : []) as Row[], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("INSERT INTO discovery_search_items")) {
      this.derivedWrites.push("search");
      this.searchDisplayBadges.push(JSON.parse(String(values[7])) as unknown[]);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE discovery_search_product_contents")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("discovery_search_product_contents") && sql.includes("SELECT")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("DELETE FROM discovery_search_items")) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("INSERT INTO discovery_item_detail_pages")) {
      this.derivedWrites.push("detail");
      this.detailDisplayBadges.push(JSON.parse(String(values[7])) as unknown[]);
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("discovery_search_catalog_categories") ||
      sql.includes("discovery_item_detail_catalog_categories") ||
      sql.includes("discovery_search_catalog_fields") ||
      sql.includes("discovery_item_detail_catalog_fields")
    ) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`Unexpected query: ${sql}`);
  }
}

function withQueryConcurrencyProbe(db: PgQueryable): { db: PgQueryable; getMaxActiveQueryCount: () => number } {
  let activeQueryCount = 0;
  let maxActiveQueryCount = 0;

  return {
    db: {
      query: (async (sql: string, values?: readonly unknown[]) => {
        activeQueryCount += 1;
        maxActiveQueryCount = Math.max(maxActiveQueryCount, activeQueryCount);
        try {
          await Promise.resolve();
          return await db.query(sql, values);
        } finally {
          activeQueryCount -= 1;
        }
      }) as PgQueryable["query"],
    },
    getMaxActiveQueryCount: () => maxActiveQueryCount,
  };
}

function catalogItemRow(slug: string): Record<string, unknown> {
  return {
    catalog_item_id: "cat_1",
    slug,
    language_code: "en",
    title_i18n: { defaultLocale: "en", values: { en: "Old Title" } },
    title: "Old Title",
    subtitle_i18n: null,
    subtitle: null,
    display_badges: [],
    description_i18n: { defaultLocale: "en", values: { en: "Description" } },
    description: "Description",
    blueprint_id: null,
    status: "active",
    field_values: [],
    category_ids: [],
    tags: [],
    image_urls: [],
    product_asset_sets: [],
    image_fallback: null,
    updated_at: "2026-05-09T00:00:00.000Z",
  };
}

function displayIdentityEvent(overrides: Readonly<{ catalogItemId?: string; subtitle?: string }> = {}): TransportEvent {
  const catalogItemId = overrides.catalogItemId ?? "cat_1";
  return buildTransportEvent(
    "catalog.catalog-item.display-identity-resolved",
    {
      catalogItemId,
      languageCode: "en",
      title: "Charizard 4/102",
      subtitle: overrides.subtitle ?? "Base Set Rare Holo",
      badges: [
        { kind: "set-code", label: "BS" },
        { kind: "number", label: "4/102" },
        { kind: "rarity", label: "Rare Holo" },
      ],
    },
    {
      id: "evt_1",
      streamId: `catalog.item-${catalogItemId}`,
      streamVersion: 2,
      globalPosition: "2",
      tenantId: "tnt_1",
      audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
      timing: { occurredAt: "2026-06-06T22:00:00.000Z", recordedAt: "2026-06-06T22:00:00.000Z" },
    },
  );
}

function metadataRevisionEvent(): TransportEvent {
  return buildTransportEvent(
    "catalog.catalog-item.metadata-revised",
    {
      languageCode: "en",
      title: { defaultLocale: "en", values: { en: "Fallback Title" } },
      subtitle: { defaultLocale: "en", values: { en: "Fallback Subtitle" } },
      description: { defaultLocale: "en", values: { en: "Revised description" } },
    },
    {
      id: "evt_2",
      streamId: "catalog.item-cat_1",
      streamVersion: 3,
      globalPosition: "3",
      tenantId: "tnt_1",
      audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
      timing: { occurredAt: "2026-06-06T23:00:00.000Z", recordedAt: "2026-06-06T23:00:00.000Z" },
    },
  );
}

function dimensionOptionsReorderedEvent(): TransportEvent {
  return buildTransportEvent(
    "catalog.dimension.options-reordered",
    { optionIds: ["opt_lp", "opt_nm"] },
    {
      id: "evt_dimension_options",
      streamId: "catalog.dimension-dim_condition",
      streamVersion: 4,
      globalPosition: "4",
      tenantId: "tnt_1",
      audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
      timing: { occurredAt: "2026-06-06T23:30:00.000Z", recordedAt: "2026-06-06T23:30:00.000Z" },
    },
  );
}

describe("Discovery display identity projection", () => {
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])("locks and rebinds installed views: suggestions=%s similar=%s", async (suggestions, similar) => {
    const db = new DiscoveryProjectionDb();
    db.suggestionReaderViewInstalled = suggestions;
    db.similarItemsReaderViewInstalled = similar;

    await rebuildDiscoverySearchIndex(db);

    expect(db.queries.filter((sql) => sql === lockDiscoverySuggestionReaderViewLifecycleSql)).toHaveLength(1);
    expect(db.queries.filter((sql) => sql.includes("to_regclass("))).toEqual([discoverySearchReaderViewsInstalledSql]);
    const beforeSwap = [
      lockDiscoverySuggestionReaderViewLifecycleSql,
      discoverySearchReaderViewsInstalledSql,
      ...(similar ? [similarItemsReaderViewSql] : []),
      ...(suggestions ? [lockDiscoverySuggestionReaderViewSql] : []),
      "LOCK TABLE discovery_search_items, discovery_search_item_identity_terms IN ACCESS EXCLUSIVE MODE",
    ];
    const lockStart = db.queries.indexOf(lockDiscoverySuggestionReaderViewLifecycleSql);
    expect(lockStart).toBeGreaterThanOrEqual(0);
    expect(db.queries.slice(lockStart, lockStart + beforeSwap.length)).toEqual(beforeSwap);
    const tail = [
      "ALTER TABLE discovery_search_items_previous RENAME TO discovery_search_items_rebuild",
      "ALTER TABLE discovery_search_item_identity_terms RENAME TO discovery_search_item_identity_terms_previous",
      "ALTER TABLE discovery_search_item_identity_terms_rebuild RENAME TO discovery_search_item_identity_terms",
      "ALTER TABLE discovery_search_item_identity_terms_previous RENAME TO discovery_search_item_identity_terms_rebuild",
      ...(suggestions ? [discoverySuggestionReaderViewSql] : []),
      ...(similar ? [similarItemsReaderViewSql] : []),
    ];
    expect(db.queries.slice(-tail.length)).toEqual(tail);
  });

  it("updates search source and derived rows from Catalog display identity facts", async () => {
    const db = new DiscoveryProjectionDb();
    const handlers = buildDiscoverySearchItemProjectionHandlers(db);

    await handlers["catalog.catalog-item.display-identity-resolved"]?.(displayIdentityEvent());

    expect(db.searchCatalogItems.get("cat_1")).toMatchObject({
      language_code: "en",
      title: "Charizard 4/102",
      subtitle: "Base Set Rare Holo",
      display_badges: [
        { kind: "set-code", label: "BS" },
        { kind: "number", label: "4/102" },
        { kind: "rarity", label: "Rare Holo" },
      ],
    });
    expect(db.redirectWrites[0]?.slice(0, 3)).toEqual(["item", "old-title-cat-1", "cat_1"]);
    expect(db.derivedWrites).toContain("search");
    expect(db.identityTerms.get("cat_1")).toEqual(["base", "charizard", "holo", "rare", "set"]);
    expect(db.searchDisplayBadges.at(-1)).toEqual([
      { kind: "set-code", label: "BS" },
      { kind: "number", label: "4/102" },
      { kind: "rarity", label: "Rare Holo" },
    ]);

    await rebuildDiscoverySearchIndex(db);
    expect(db.searchDisplayBadges.at(-1)).toEqual([
      { kind: "set-code", label: "BS" },
      { kind: "number", label: "4/102" },
      { kind: "rarity", label: "Rare Holo" },
    ]);
  });

  it("updates item detail source and derived rows from Catalog display identity facts", async () => {
    const db = new DiscoveryProjectionDb();
    const handlers = buildDiscoveryItemDetailProjectionHandlers(db);

    await handlers["catalog.catalog-item.display-identity-resolved"]?.(displayIdentityEvent());

    expect(db.detailCatalogItems.get("cat_1")).toMatchObject({
      language_code: "en",
      title: "Charizard 4/102",
      subtitle: "Base Set Rare Holo",
      display_badges: [
        { kind: "set-code", label: "BS" },
        { kind: "number", label: "4/102" },
        { kind: "rarity", label: "Rare Holo" },
      ],
    });
    expect(db.redirectWrites[0]?.slice(0, 3)).toEqual(["item", "old-title-cat-1", "cat_1"]);
    expect(db.derivedWrites).toContain("detail");
    expect(db.detailDisplayBadges.at(-1)).toEqual([
      { kind: "set-code", label: "BS" },
      { kind: "number", label: "4/102" },
      { kind: "rarity", label: "Rare Holo" },
    ]);
  });

  it("keeps search display labels and slug stable when fallback metadata is revised", async () => {
    const db = new DiscoveryProjectionDb();
    const handlers = buildDiscoverySearchItemProjectionHandlers(db);

    await handlers["catalog.catalog-item.metadata-revised"]?.(metadataRevisionEvent());

    expect(db.searchCatalogItems.get("cat_1")).toMatchObject({
      slug: "old-title-cat-1",
      title: "Old Title",
      subtitle: null,
      description: "Revised description",
    });
    expect(db.redirectWrites).toHaveLength(0);
    expect(db.derivedWrites).toContain("search");
  });

  it.each([
    ["search", buildDiscoverySearchItemProjectionHandlers, "searchCatalogItems"],
    ["item detail", buildDiscoveryItemDetailProjectionHandlers, "detailCatalogItems"],
  ] as const)("redirects each old address to the new one in %s, once per change", async (_name, build, rows) => {
    const db = new DiscoveryProjectionDb();
    const handlers = build(db);
    const apply = (subtitle: string) =>
      handlers["catalog.catalog-item.display-identity-resolved"]?.(displayIdentityEvent({ subtitle }));
    const slug = () => db[rows].get("cat_1")?.slug;

    await apply("Base Set Rare Holo");
    const first = slug();
    await apply("Base Set Rare Holo - 1st Edition");
    const second = slug();
    await apply("Base Set Rare Holo - 1st Edition");

    expect(new Set(["old-title-cat-1", first, second]).size).toBe(3);
    expect(slug()).toBe(second);
    expect(db.redirectWrites.map((write) => write.slice(0, 4))).toEqual([
      ["item", "old-title-cat-1", "cat_1", first],
      ["item", first, "cat_1", second],
    ]);
  });

  it.each([
    ["search", buildDiscoverySearchItemProjectionHandlers, "searchCatalogItems"],
    ["item detail", buildDiscoveryItemDetailProjectionHandlers, "detailCatalogItems"],
  ] as const)("gives two printings of one card their own words and address in %s", async (_name, build, rows) => {
    const db = new DiscoveryProjectionDb();
    db.addCatalogItem("cat_2", "old-title-cat-2");
    const handlers = build(db);

    for (const event of [
      displayIdentityEvent({ catalogItemId: "cat_1", subtitle: "Base Set - Unlimited" }),
      displayIdentityEvent({ catalogItemId: "cat_2", subtitle: "Base Set - 1st Edition" }),
    ])
      await handlers["catalog.catalog-item.display-identity-resolved"]?.(event);

    expect(db[rows].get("cat_1")).toMatchObject({
      subtitle: "Base Set - Unlimited",
      slug: expect.stringMatching(/^charizard-4-102-base-set-unlimited-cat-1-/),
    });
    expect(db[rows].get("cat_2")).toMatchObject({
      subtitle: "Base Set - 1st Edition",
      slug: expect.stringMatching(/^charizard-4-102-base-set-1st-edition-cat-2-/),
    });
  });

  it("keeps item detail display labels and slug stable when fallback metadata is revised", async () => {
    const db = new DiscoveryProjectionDb();
    const handlers = buildDiscoveryItemDetailProjectionHandlers(db);

    await handlers["catalog.catalog-item.metadata-revised"]?.(metadataRevisionEvent());

    expect(db.detailCatalogItems.get("cat_1")).toMatchObject({
      slug: "old-title-cat-1",
      title: "Old Title",
      subtitle: null,
      description: "Revised description",
    });
    expect(db.redirectWrites).toHaveLength(0);
    expect(db.derivedWrites).toContain("detail");
  });

  it("serializes search projection same-client dimension option updates", async () => {
    const probe = withQueryConcurrencyProbe(new DiscoveryProjectionDb());
    const handlers = buildDiscoverySearchItemProjectionHandlers(probe.db);

    await handlers["catalog.dimension.options-reordered"]?.(dimensionOptionsReorderedEvent());

    expect(probe.getMaxActiveQueryCount()).toBe(1);
  });

  it("serializes item detail projection same-client dimension option updates", async () => {
    const rawDb = new DiscoveryProjectionDb();
    const probe = withQueryConcurrencyProbe(rawDb);
    const handlers = buildDiscoveryItemDetailProjectionHandlers(probe.db);

    await handlers["catalog.dimension.options-reordered"]?.(dimensionOptionsReorderedEvent());

    expect(probe.getMaxActiveQueryCount()).toBe(1);
    expect(rawDb.queries.some((query) => query.includes("discovery_item_detail_catalog_blueprints"))).toBe(true);
  });
});
