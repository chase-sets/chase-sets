import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { module as catalogModule } from "@chase-sets/catalog";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { module as checkoutModule } from "@chase-sets/checkout";
import { module as collectionsModule } from "@chase-sets/collections";
import { module as identityModule } from "@chase-sets/identity";
import { module as inventoryModule } from "@chase-sets/inventory";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { module as orderingModule } from "@chase-sets/ordering";
import { createNoopCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  drainContextProcesses,
  rebuildContextProjectionGroup,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
} from "@chase-sets/bounded-context-runtime";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildDiscoveryApi } from "../../api";
import {
  buildDiscoverySearchItemProjectionHandlers,
  rebuildDiscoverySearchIndex,
  type DiscoverySearchIndexRebuildOptions,
} from "../../features/search/read-model/projection";
import { createDiscoveryServices } from "../../support/runtime-support/services";
import { buildDiscoveryMarketProjectionHandlers } from "../../support/market-support/projection";
import { nativeHostReferenceRunner } from "../../features/search/tests/native-host-reference-test-support";
import { module as discoveryModule } from "../..";
import { verifyDiscoverySearchIdentityTerms } from "./search-identity-terms.test-support";
import {
  searchDiscoveryItems,
  searchDiscoveryItemsByNaturalKey,
  searchDiscoverySemanticItems,
  lookupDiscoveryCorrectionTerms,
  type DiscoverySearchParams,
} from "../../features/search/read-model/queries";
import { retrieveDiscoveryItems } from "../../features/search/read-model/hybrid-retrieval";
import { createQueryEmbeddingCache } from "../../features/search/domain/query-embedding-cache";
import {
  refreshAllSearchIndexMarketSignals,
  refreshSearchIndexMarketSignals,
} from "../../features/search/read-model/market-signals";
import { suggestDiscoveryItems } from "../../features/search/read-model/suggestions";
import { classifyProtectedSearchTokens } from "../../features/search/domain/protected-search-tokens";
import { lookupServedSearchSetCodes } from "../../features/search/read-model/queries";
import { queryVocabularyPolicy } from "../../features/search/domain/query-vocabulary-policy";
import { readRustCategoryDetail, readRustCategoryList } from "./category-list-parity.test-support";
import { proveListingDetail } from "./listing-detail-parity.test-support";

const queryVocabulary = queryVocabularyPolicy.defaultValue;

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
type DiscoveryAcceptanceContextName =
  | "catalog"
  | "checkout"
  | "collections"
  | "identity"
  | "inventory"
  | "marketplace"
  | "ordering"
  | "discovery";

function requireDatabaseBaseUrl(): string {
  if (!databaseBaseUrl) {
    throw new Error("TEST_DATABASE_URL is required for database-backed discovery tests.");
  }

  return databaseBaseUrl;
}

const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_test" as never,
  },
};

let catalogServices: ReturnType<typeof catalogModule.createServices>;
let discoveryServices: ReturnType<typeof createDiscoveryServices>;
let subscriptionRunners: ReturnType<typeof resolveModuleSubscriptions>;
let projectionGroups: ReturnType<typeof resolveModuleProjectionGroups>;
let app: Hono;
let snapshots: MultiContextTestSnapshots<DiscoveryAcceptanceContextName> | undefined;
let pools: Readonly<Record<DiscoveryAcceptanceContextName, PgTransactionalPool>>;

async function rebuildSearchIndex(options: DiscoverySearchIndexRebuildOptions = {}): Promise<void> {
  await withPgTransaction(pools.discovery, (db) => rebuildDiscoverySearchIndex(db, options));
}

async function sendCommand<Command>(
  handler: (input: { streamId: string; command: Command; context: EventStoreContext }) => Promise<unknown>,
  streamId: string,
  command: Command,
) {
  return handler({ streamId, command, context });
}

function l10n(en: string, values: Record<string, string> = {}) {
  return {
    defaultLocale: "en" as const,
    values: {
      en,
      ...values,
    },
  };
}

const itemSeed = {
  dimensionId: "dim_condition",
  optionId: "chc_nm",
  fieldId: "fld_name",
  blueprintId: "bpr_card",
  categoryId: "cat_pokemon",
  itemId: "cat_charizard",
  japaneseItemId: "cat_japanese_charizard",
};

describe("Discovery removal handler reachability", () => {
  it("legacy-modern parity", async () => {
    const legacy = {
      reportId: "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      reportCount: 3,
      threshold: 3,
      autoUnlistedAt: "2026-07-23T03:00:01.000Z",
    };
    for (const data of [
      legacy,
      {
        ...legacy,
        listingEnforcement: {
          version: 1,
          listingEnforcementActionId: "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          accountId: "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          source: "automatic-report-threshold",
          sourceActionId: legacy.reportId,
          occurredAt: legacy.autoUnlistedAt,
        },
      },
    ]) {
      const writes: { sql: string; values: readonly unknown[] }[] = [];
      const db: PgQueryable = {
        async query(sql: string, values: readonly unknown[] = []) {
          if (sql.startsWith("UPDATE ")) writes.push({ sql, values });
          return { rows: [], rowCount: 0 };
        },
      };
      await buildDiscoveryMarketProjectionHandlers(db)["marketplace.listing.auto-unlisted"]!(
        projectionEvent("marketplace.listing.auto-unlisted", data, "marketplace.listing-lst_1", 1),
      );
      // Independent expected SQL contract from immutable base 43d1c261; no new identity column or write.
      expect(writes).toEqual([
        {
          sql: "UPDATE discovery_market_listings SET status = $1, updated_at = $2 WHERE listing_id = $3",
          values: ["paused", "2026-07-23T03:00:01.000Z", "lst_1"],
        },
      ]);
    }
  });

  it("operator removal matches automatic visibility without erasing another source row", async () => {
    const rows = new Map([
      ["lst_1", { account_id: "acc_1", status: "active" }],
      ["lst_2", { account_id: "acc_2", status: "active" }],
    ]);
    const db: PgQueryable = {
      async query(sql: string, values: readonly unknown[] = []) {
        if (sql.startsWith("UPDATE discovery_market_listings")) {
          const row = rows.get(String(values[2]));
          if (row) row.status = String(values[0]);
        }
        return { rows: [], rowCount: 0 };
      },
    };
    const handlers = buildDiscoveryMarketProjectionHandlers(db);
    expect(rows.get("lst_1")?.status).toBe("active");
    await handlers["marketplace.listing.operator-unlisted"]!(
      projectionEvent("marketplace.listing.operator-unlisted", {}, "marketplace.listing-lst_1", 1),
    );
    expect(rows.get("lst_1")).toEqual({ account_id: "acc_1", status: "paused" });
    expect(rows.get("lst_2")).toEqual({ account_id: "acc_2", status: "active" });
  });
});

describe("marketplace search", () => {
  const foil = [{ dimensionId: "finish", optionId: "foil" }];
  const variants = ["nonfoil", "foil", "etched"].map((optionId) => ({
    dimensionId: "finish",
    label: "Finish",
    optionId,
    optionLabel: optionId,
  }));

  async function variantItem(id = "variant", options = variants) {
    await pools.discovery.query(
      `INSERT INTO discovery_search_items
       (catalog_item_id, slug, title, status, dimension_filter_values, category_slugs, set_code, card_number, search_text, search_text_simple, search_embedding)
       VALUES ($1, $1, 'Variant dragon', 'active', $2::jsonb, '["cards"]', 'sv04', '123',
         to_tsvector('english', 'variant dragon'), to_tsvector('simple', 'variant dragon'), $3::halfvec(1024))`,
      [id, JSON.stringify(options), `[1,${Array(1023).fill(0).join(",")}]`],
    );
  }

  async function variantListing(id: string, price: string, options = foil, currency = "USD", item = "variant") {
    await pools.discovery.query(
      `INSERT INTO discovery_market_accounts (account_id) VALUES ('variant-seller') ON CONFLICT DO NOTHING`,
    );
    await pools.discovery.query(
      `INSERT INTO discovery_market_listings
       (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, price_currency_code,
        listing_stream_version, quantity_cap, supply_total_quantity, active_held_quantity, status, product_measure_snapshot, selected_options)
       VALUES ($1, 'variant-seller', $1, $2, $1, $3, $4, 1, 4, 10, 2, 'active', '{}', $5::jsonb)`,
      [id, item, price, currency, JSON.stringify(options)],
    );
  }

  async function variantOffer(id: string, options = foil, item = "variant") {
    await pools.discovery.query(
      `INSERT INTO discovery_market_accounts (account_id) VALUES ('synthetic-buyer') ON CONFLICT DO NOTHING`,
    );
    await pools.discovery.query(
      `INSERT INTO discovery_offer_demand_matches
       (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount, price_currency_code,
        offer_stream_version, selected_options)
       VALUES ($1, 'synthetic-buyer', $2, $1, 'Variant dragon', '99', 'USD', 1, $3::jsonb)`,
      [id, item, JSON.stringify(options)],
    );
  }

  async function variantSearch(params: DiscoverySearchParams = {}) {
    return searchDiscoveryItems(
      pools.discovery,
      { search: "variant", includeTotal: true, ...params },
      { queryVocabulary },
    );
  }

  it("same-listing variant commerce", async () => {
    await variantItem();
    await variantListing("nonfoil", "2", [{ dimensionId: "finish", optionId: "nonfoil" }]);
    await variantListing("foil", "20");
    await refreshAllSearchIndexMarketSignals(pools.discovery);
    const selected = { dimensionFilters: foil };
    expect((await variantSearch({ ...selected, priceMax: "3" })).total).toBe(0);
    await variantListing("nonfoil-eur", "2", [{ dimensionId: "finish", optionId: "nonfoil" }], "EUR");
    expect((await variantSearch({ ...selected, priceMin: "10" })).items[0]?.market_summary).toEqual({
      lowest_price_amount: "20",
      lowest_price_currency_code: "USD",
      active_listing_count: 1,
      total_visible_quantity: 4,
    });
    await variantListing("etched", "25", [{ dimensionId: "finish", optionId: "etched" }]);
    expect(
      (await variantSearch({ dimensionFilters: [...foil, { dimensionId: "finish", optionId: "etched" }] })).items[0]
        ?.market_summary?.active_listing_count,
    ).toBe(2);
    await variantListing("foil-eur", "15", foil, "EUR");
    expect((await variantSearch(selected)).items[0]?.market_summary).toMatchObject({
      lowest_price_amount: null,
      lowest_price_currency_code: null,
    });
    expect((await variantSearch({ ...selected, priceMin: "10" })).total).toBe(0);
    await pools.discovery.query(`DELETE FROM discovery_market_listings WHERE listing_id = 'foil-eur'`);
    await pools.discovery.query(
      `UPDATE discovery_market_listings SET active_held_quantity = 9 WHERE listing_id = 'foil'`,
    );
    expect((await variantSearch(selected)).items[0]?.market_summary?.total_visible_quantity).toBe(1);
    for (const restriction of [
      "active_held_quantity = 10",
      "product_measure_snapshot = NULL",
      "status = 'withdrawn'",
      "listing_stream_version = 0",
      "quantity_cap = 0",
    ]) {
      await pools.discovery.query(`UPDATE discovery_market_listings SET ${restriction} WHERE listing_id = 'foil'`);
      expect((await variantSearch({ ...selected, inStock: true })).total, restriction).toBe(0);
      await pools.discovery.query(
        `UPDATE discovery_market_listings SET active_held_quantity = 2, product_measure_snapshot = '{}', status = 'active', listing_stream_version = 1, quantity_cap = 4 WHERE listing_id = 'foil'`,
      );
    }
    await pools.discovery.query(
      `UPDATE discovery_market_accounts SET seller_listing_availability_status = 'unavailable'`,
    );
    expect((await variantSearch({ ...selected, inStock: true })).total).toBe(0);
    await pools.discovery.query(
      `UPDATE discovery_market_accounts SET seller_listing_availability_status = 'available'`,
    );
    const disjoint = [
      ...variants,
      { dimensionId: "condition", label: "Condition", optionId: "mint", optionLabel: "Mint" },
      { dimensionId: "grade", label: "Grade", optionId: "10", optionLabel: "10" },
    ];
    await pools.discovery.query(`UPDATE discovery_search_items SET dimension_filter_values = $1::jsonb`, [
      JSON.stringify(disjoint),
    ]);
    await variantListing("mint", "30", [...foil, { dimensionId: "condition", optionId: "mint" }]);
    await variantListing("grade", "40", [...foil, { dimensionId: "grade", optionId: "10" }]);
    const groups = [...foil, { dimensionId: "condition", optionId: "mint" }, { dimensionId: "grade", optionId: "10" }];
    expect((await variantSearch({ dimensionFilters: groups })).total).toBe(1);
    expect((await variantSearch({ dimensionFilters: groups, inStock: true })).total).toBe(0);
    await variantListing("both", "50", groups);
    expect((await variantSearch({ dimensionFilters: groups, inStock: true })).total).toBe(1);
  });

  it("prospective variant facet counts", async () => {
    await variantItem();
    await variantListing("nonfoil", "2", [{ dimensionId: "finish", optionId: "nonfoil" }]);
    await variantListing("foil", "20");
    await variantOffer("demand-1");
    await variantOffer("demand-2");
    const count = async (params: DiscoverySearchParams, optionId = "foil", expectedSelectedCount?: number) => {
      const selection = params.dimensionFilters ?? foil;
      const result = await variantSearch({ dimensionFilters: foil, ...params });
      const group = result.facets.find((group) => group.id === "finish");
      const value = group?.values.find((value) => value.id === optionId);
      if (selection.some((filter) => filter.dimensionId === "finish" && filter.optionId === optionId)) {
        expect(group).toBeDefined();
        expect(value).toEqual({
          id: optionId,
          label: optionId,
          count: expectedSelectedCount ?? expect.any(Number),
          selected: true,
        });
      }
      return value?.count ?? 0;
    };
    for (const marketActivity of [undefined, "listings", "offers", "any"] as const) {
      expect(await count({ marketActivity, priceMax: "3" }, "foil", 0)).toBe(0);
      expect(await count({ marketActivity, priceMin: "10" })).toBe(
        marketActivity === "offers" ? 2 : marketActivity === "any" ? 3 : 1,
      );
    }
    await pools.discovery.query(`DELETE FROM discovery_market_listings WHERE listing_id = 'foil'`);
    for (const marketActivity of ["offers", "any"] as const) {
      expect(await count({ marketActivity })).toBe(2);
      for (const restriction of [{ inStock: true }, { priceMin: "10" }, { priceMax: "30" }]) {
        expect(await count({ marketActivity, ...restriction }, "foil", 0)).toBe(0);
        expect((await variantSearch({ dimensionFilters: foil, marketActivity, ...restriction })).total).toBe(0);
      }
    }
    await variantListing("foil", "20");
    for (const marketActivity of ["offers", "any"] as const) {
      for (const restriction of [{ inStock: true }, { priceMin: "10" }, { priceMax: "30" }]) {
        expect(await count({ marketActivity, ...restriction })).toBe(marketActivity === "offers" ? 2 : 3);
      }
    }
    await variantListing("foil-eur", "21", foil, "EUR");
    expect(await count({ priceMin: "10" })).toBe(0);
    await pools.discovery.query(
      `UPDATE discovery_market_accounts SET seller_listing_availability_status = 'unavailable'`,
    );
    expect(await count({ marketActivity: "listings" })).toBe(0);
    expect(await count({ marketActivity: "any" })).toBe(2);
    expect(await count({ marketActivity: "offers", inStock: true })).toBe(0);
    expect(await count({})).toBe(1);
    // Independent contributor oracle: every substituted query and count agree,
    // including zero supply and two distinct submitted offer IDs for one item.
    for (const marketActivity of ["listings", "offers", "any"] as const) {
      for (const optionId of ["foil", "nonfoil", "etched"]) {
        const selection = [{ dimensionId: "finish", optionId }];
        const result = await variantSearch({ dimensionFilters: selection, marketActivity });
        const expectedIds = marketActivity === "listings" || optionId !== "foil" ? [] : ["demand-1", "demand-2"];
        expect(result.total).toBe(expectedIds.length ? 1 : 0);
        expect(await count({ marketActivity }, optionId)).toBe(expectedIds.length);
      }
    }
    await pools.discovery.query(
      `UPDATE discovery_market_accounts SET seller_listing_availability_status = 'available'`,
    );
    await pools.discovery.query(`DELETE FROM discovery_market_listings WHERE listing_id = 'foil-eur'`);
    await variantItem("other-card");
    await variantListing("other-foil", "22", foil, "USD", "other-card");
    await variantOffer("other-demand", foil, "other-card");
    const rows = await variantSearch({ marketActivity: "any", dimensionFilters: foil, priceMin: "10" });
    expect(rows.total).toBe(2);
    expect(rows.category_counts).toEqual([{ slug: "cards", count: 2 }]);
    expect(await count({ marketActivity: "any", priceMin: "10" })).toBe(5);
    const multiOptions = [
      ...variants,
      { dimensionId: "condition", label: "Condition", optionId: "mint", optionLabel: "Mint" },
      { dimensionId: "condition", label: "Condition", optionId: "good", optionLabel: "Good" },
      { dimensionId: "grade", label: "Grade", optionId: "10", optionLabel: "10" },
    ];
    await pools.discovery.query(`UPDATE discovery_search_items SET dimension_filter_values = $1::jsonb`, [
      JSON.stringify(multiOptions),
    ]);
    const condition = { dimensionId: "condition", optionId: "mint" };
    const good = { dimensionId: "condition", optionId: "good" };
    const grade = { dimensionId: "grade", optionId: "10" };
    await variantListing("disjoint-condition", "20", [...foil, condition]);
    await variantListing("disjoint-grade", "20", [...foil, grade]);
    const dimensionFilters = [...foil, condition, good, grade];
    expect(await count({ dimensionFilters, marketActivity: "listings", inStock: true }, "foil", 0)).toBe(0);
    const selectedZeroResult = await variantSearch({ dimensionFilters, marketActivity: "listings", inStock: true });
    for (const selection of dimensionFilters) {
      const group = selectedZeroResult.facets.find((group) => group.id === selection.dimensionId);
      const fixture = multiOptions.find(
        (option) => option.dimensionId === selection.dimensionId && option.optionId === selection.optionId,
      )!;
      expect(group).toBeDefined();
      expect(group?.values.find((value) => value.id === selection.optionId)).toEqual({
        id: selection.optionId,
        label: fixture.optionLabel,
        count: 0,
        selected: true,
      });
    }
    await variantListing("all-groups", "20", [...foil, good, grade]);
    expect(await count({ dimensionFilters, marketActivity: "listings", inStock: true })).toBe(1);
    expect(
      (await variantSearch({ dimensionFilters, marketActivity: "listings", inStock: true })).items.map(
        (item) => item.catalog_item_id,
      ),
    ).toEqual(["variant"]);
    expect(await count({ dimensionFilters, marketActivity: "offers", inStock: true })).toBe(0);
    await variantOffer("all-groups-demand", [...foil, good, grade]);
    expect(await count({ dimensionFilters, marketActivity: "offers", inStock: true })).toBe(1);
    expect(await count({ dimensionFilters, marketActivity: "any", inStock: true })).toBe(2);
  });

  it("any market activity finds an item with listings, with offers or with both, once each", async () => {
    const nonfoil = [{ dimensionId: "finish", optionId: "nonfoil" }];
    for (const id of ["only-listings", "only-offers", "both", "neither", "none-visible"]) await variantItem(id);
    await variantListing("only-listings-1", "5", foil, "USD", "only-listings");
    await variantListing("only-listings-2", "6", nonfoil, "USD", "only-listings");
    await variantOffer("only-offers-1", foil, "only-offers");
    await variantOffer("only-offers-2", foil, "only-offers");
    await variantListing("both-1", "7", foil, "USD", "both");
    await variantOffer("both-2", nonfoil, "both");
    await variantListing("none-visible-1", "8", foil, "USD", "none-visible");
    await variantOffer("none-visible-2", foil, "none-visible");
    await pools.discovery.query(
      `UPDATE discovery_market_listings SET status = 'paused' WHERE listing_id = 'none-visible-1'`,
    );
    await pools.discovery.query(
      `UPDATE discovery_offer_demand_matches SET status = 'withdrawn' WHERE offer_id = 'none-visible-2'`,
    );
    const found = async (params: DiscoverySearchParams) => {
      const result = await variantSearch(params);
      const ids = result.items.map((item) => item.catalog_item_id);
      expect(result.total).toBe(ids.length);
      return ids;
    };

    expect((await found({ marketActivity: "any" })).sort()).toEqual(["both", "only-listings", "only-offers"]);
    expect((await found({ marketActivity: "listings" })).sort()).toEqual(["both", "only-listings"]);
    expect((await found({ marketActivity: "offers" })).sort()).toEqual(["both", "only-offers"]);
    expect((await found({})).sort()).toEqual(["both", "neither", "none-visible", "only-listings", "only-offers"]);

    // A selected option narrows both sides: the listing or the offer itself must carry it.
    expect((await found({ marketActivity: "any", dimensionFilters: foil })).sort()).toEqual([
      "both",
      "only-listings",
      "only-offers",
    ]);
    expect((await found({ marketActivity: "any", dimensionFilters: nonfoil })).sort()).toEqual([
      "both",
      "only-listings",
    ]);
    // With a price order or a stock filter the listing side reads the selected option's own summary.
    expect(await found({ marketActivity: "any", dimensionFilters: foil, sort: "price_asc" })).toEqual([
      "only-listings",
      "both",
      "only-offers",
    ]);
    expect(await found({ marketActivity: "any", dimensionFilters: nonfoil, sort: "price_desc" })).toEqual([
      "only-listings",
      "both",
    ]);
    expect((await found({ marketActivity: "any", dimensionFilters: foil, inStock: true })).sort()).toEqual([
      "both",
      "only-listings",
    ]);
    // Without a selected option the order reads each item's stored lowest price, which these rows do not project.
    expect((await found({ marketActivity: "any", sort: "price_asc" })).sort()).toEqual([
      "both",
      "only-listings",
      "only-offers",
    ]);

    // Page by page, every item comes once and in the order of the whole list.
    for (const params of [
      { marketActivity: "any" },
      { marketActivity: "any", sort: "price_asc" },
      { marketActivity: "any", dimensionFilters: foil, sort: "price_desc" },
    ] satisfies DiscoverySearchParams[]) {
      const whole = await found(params);
      const paged: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await variantSearch({ ...params, limit: 1, cursor });
        paged.push(...page.items.map((item) => item.catalog_item_id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor && paged.length <= whole.length);
      expect(paged).toEqual(whole);
    }
  });

  it("selected variant retrieval summaries agree across lexical structured and semantic rescue", async () => {
    await variantItem();
    await variantListing("nonfoil", "2", [{ dimensionId: "finish", optionId: "nonfoil" }]);
    await variantListing("foil", "20");
    const params = { search: "variant dragon", dimensionFilters: foil };
    await variantItem("semantic-variant");
    await pools.discovery.query(`UPDATE discovery_search_items
      SET title = 'Azure creature', set_code = 'sv05', card_number = '1',
        search_text = to_tsvector('english', 'azure creature'), search_text_simple = to_tsvector('simple', 'azure creature')
      WHERE catalog_item_id = 'semantic-variant'`);
    await variantListing(
      "semantic-nonfoil",
      "1",
      [{ dimensionId: "finish", optionId: "nonfoil" }],
      "USD",
      "semantic-variant",
    );
    await variantListing("semantic-foil", "30", foil, "USD", "semantic-variant");
    const lexical = await variantSearch(params);
    const structured = await searchDiscoveryItemsByNaturalKey(
      pools.discovery,
      { setCode: "sv04", cardNumber: "123" },
      params,
    );
    const vector = [1, ...Array<number>(1023).fill(0)];
    const semantic = await searchDiscoverySemanticItems(pools.discovery, params, vector);
    expect(structured.items[0]?.market_summary).toEqual(lexical.items[0]?.market_summary);
    expect(semantic.find(({ item }) => item.catalog_item_id === "variant")?.item.market_summary).toEqual(
      lexical.items[0]?.market_summary,
    );
    expect(
      semantic.find(({ item }) => item.catalog_item_id === "semantic-variant")?.item.market_summary
        ?.lowest_price_amount,
    ).toBe("30");
    const actual = await retrieveDiscoveryItems(
      {
        db: pools.discovery,
        queryVocabulary,
        rescueEnabled: true,
        provider: {
          model: "synthetic",
          dimensions: 1024,
          embed: async () => ({ vectors: [vector], totalTokens: 0 }),
        },
        cache: createQueryEmbeddingCache(),
      },
      params,
    );
    expect(actual.items[0]?.market_summary).toEqual(lexical.items[0]?.market_summary);
    expect(actual.retrievalMode).toBe("rescue");
    expect(
      actual.items.find((item) => item.catalog_item_id === "semantic-variant")?.market_summary?.lowest_price_amount,
    ).toBe("30");
    await pools.discovery.query(`DELETE FROM discovery_market_listings WHERE listing_id = 'foil'`);
    await variantOffer("demand");
    for (const marketActivity of ["offers", "any"] as const) {
      const result = await variantSearch({ dimensionFilters: foil, marketActivity });
      expect(result.total).toBe(1);
      expect(result.items[0]?.market_summary).toBeNull();
    }
  });

  it("withdrawal survives shadow cutover", async () => {
    await variantItem();
    await variantListing("foil", "20");
    await refreshAllSearchIndexMarketSignals(pools.discovery);
    await pools.discovery.query(
      `CREATE TABLE discovery_search_items_rebuild (LIKE discovery_search_items INCLUDING ALL)`,
    );
    const copied =
      "catalog_item_id, slug, title, status, dimension_filter_values, search_text, search_text_simple, lowest_price_amount, lowest_price_currency_code, visible_quantity";
    await pools.discovery.query(
      `INSERT INTO discovery_search_items_rebuild (${copied}) SELECT ${copied} FROM discovery_search_items`,
    );
    await pools.discovery.query(`UPDATE discovery_market_listings SET status = 'withdrawn'`);
    await refreshAllSearchIndexMarketSignals(pools.discovery);
    // Bypass mutant: an inner grouped aggregate refresh never visits absent
    // supply. It demonstrably keeps the shadow's withdrawn price and stock.
    await pools.discovery.query(`UPDATE discovery_search_items_rebuild AS item
      SET lowest_price_amount = market.price, visible_quantity = market.quantity
      FROM (SELECT catalog_catalog_item_id, MIN(price_amount::numeric) AS price, SUM(quantity_cap) AS quantity
        FROM discovery_market_listings WHERE status = 'active' GROUP BY catalog_catalog_item_id) AS market
      WHERE item.catalog_item_id = market.catalog_catalog_item_id`);
    const mutant = await pools.discovery.query(
      `SELECT lowest_price_amount::text AS price, visible_quantity FROM discovery_search_items_rebuild`,
    );
    expect(mutant.rows).toEqual([{ price: "20", visible_quantity: 4 }]);
    await refreshAllSearchIndexMarketSignals(pools.discovery, "discovery_search_items_rebuild");
    await pools.discovery.query(`ALTER TABLE discovery_search_items RENAME TO discovery_search_items_previous`);
    await pools.discovery.query(`ALTER TABLE discovery_search_items_rebuild RENAME TO discovery_search_items`);
    for (const dimensionFilters of [undefined, foil]) {
      expect((await variantSearch({ dimensionFilters, inStock: true })).total).toBe(0);
      expect((await variantSearch({ dimensionFilters })).items[0]?.market_summary).toBeNull();
    }
    const signals = await pools.discovery.query(
      `SELECT lowest_price_amount, visible_quantity FROM discovery_search_items`,
    );
    expect(signals.rows).toEqual([{ lowest_price_amount: null, visible_quantity: null }]);
  });

  it("selected variant enlarged-cardinality query plans and cold/warm measurements", async () => {
    await pools.discovery.query(`INSERT INTO discovery_market_accounts (account_id) VALUES ('variant-seller')`);
    await pools.discovery.query(
      `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, dimension_filter_values, search_text, search_text_simple)
       SELECT 'perf-' || n, 'perf-' || n, 'Variant dragon', 'active', $1::jsonb,
         to_tsvector('english', 'variant dragon'), to_tsvector('simple', 'variant dragon')
       FROM generate_series(1, 1200) AS n`,
      [
        JSON.stringify(
          Array.from({ length: 8 }, (_, n) => ({
            dimensionId: "finish",
            label: "Finish",
            optionId: `option-${n}`,
            optionLabel: `Option ${n}`,
          })),
        ),
      ],
    );
    await pools.discovery.query(
      `INSERT INTO discovery_market_listings
       (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, price_currency_code,
        listing_stream_version, quantity_cap, status, product_measure_snapshot, selected_options)
       SELECT 'listing-' || n || '-' || option, 'variant-seller', 'inventory-' || n, 'perf-' || n, 'product-' || n || '-' || option,
         (10 + option)::text, 'USD', 1, 3, 'active', '{}',
         jsonb_build_array(jsonb_build_object('dimensionId', 'finish', 'optionId', 'option-' || option))
       FROM generate_series(1, 1200) AS n CROSS JOIN generate_series(0, 7) AS option`,
    );
    await pools.discovery.query(`ANALYZE discovery_search_items`);
    await pools.discovery.query(`ANALYZE discovery_market_listings`);
    const statements: Array<{ sql: string; values: readonly unknown[] }> = [];
    const capturing: PgQueryable = {
      query: async <Row>(sql: string, values: readonly unknown[] = []) => {
        statements.push({ sql, values });
        return pools.discovery.query<Row>(sql, values);
      },
    };
    const params: DiscoverySearchParams = {
      search: "variant",
      dimensionFilters: [{ dimensionId: "finish", optionId: "option-1" }],
      priceMin: "10",
      priceMax: "20",
      inStock: true,
      marketActivity: "any",
      sort: "price_asc",
      limit: 200,
      includeTotal: true,
    };
    const coldStart = performance.now();
    const cold = await searchDiscoveryItems(capturing, params, { queryVocabulary });
    const coldMs = performance.now() - coldStart;
    const warmStart = performance.now();
    const warm = await searchDiscoveryItems(pools.discovery, params, { queryVocabulary });
    const warmMs = performance.now() - warmStart;
    expect(cold.total).toBe(1200);
    expect(warm.items).toEqual(cold.items);
    expect(cold.facets.find((facet) => facet.id === "finish")?.values).toHaveLength(8);
    const plans = [];
    for (const statement of statements.filter(
      ({ sql }) => sql.startsWith("SELECT catalog_item_id") || sql.includes("option_market AS"),
    )) {
      const result = await pools.discovery.query<{ "QUERY PLAN": unknown }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement.sql}`,
        statement.values,
      );
      plans.push({
        surface: statement.sql.includes("option_market AS") ? "prospective-facets" : "selected-price-page",
        plan: result.rows[0]?.["QUERY PLAN"],
      });
      // An eligible-listing aggregate is set-based, never a SubPlan evaluated for
      // each item/option. Catalog JSON applicability probes are separate.
      const inspect = (node: Record<string, unknown>, correlated = false): void => {
        const subplan = correlated || node["Parent Relationship"] === "SubPlan";
        if (node["Relation Name"] === "discovery_market_listings") expect(subplan).toBe(false);
        for (const child of (node.Plans ?? []) as Record<string, unknown>[]) inspect(child, subplan);
      };
      const roots = result.rows[0]?.["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>;
      roots.forEach(({ Plan }) => inspect(Plan));
    }
    expect(plans).toHaveLength(2);
    console.info(
      "variant-query-plan",
      JSON.stringify({
        items: 1200,
        listings: 9600,
        options: 8,
        coldMs,
        warmMs,
        cachePolicy: "first query on newly inserted fixture, then unchanged warm query; no shared-cache eviction",
        plans,
      }),
    );
  });

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(requireDatabaseBaseUrl(), "discovery_acceptance", {
      catalog: (pool) => bootstrapContextDatabase(catalogModule, pool),
      checkout: (pool) => bootstrapContextDatabase(checkoutModule, pool),
      collections: (pool) => bootstrapContextDatabase(collectionsModule, pool),
      identity: (pool) => bootstrapContextDatabase(identityModule, pool),
      inventory: (pool) => bootstrapContextDatabase(inventoryModule, pool),
      marketplace: (pool) => bootstrapContextDatabase(marketplaceModule, pool),
      ordering: (pool) => bootstrapContextDatabase(orderingModule, pool),
      discovery: (pool) => bootstrapContextDatabase(discoveryModule, pool),
    });
  });

  beforeEach(async () => {
    pools = await snapshots!.restore();
    catalogServices = catalogModule.createServices(pools.catalog, {});
    const checkoutServices = checkoutModule.createServices(pools.checkout, {
      commercialTermsResolver: createNoopCommercialTermsResolver(),
    });
    const collectionsServices = collectionsModule.createServices(pools.collections, {});
    const identityServices = identityModule.createServices(pools.identity, {
      capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
    });
    const inventoryServices = inventoryModule.createServices(pools.inventory, {});
    const marketplaceServices = marketplaceModule.createServices(pools.marketplace, {
      commercialTermsResolver: createNoopCommercialTermsResolver(),
    });
    // Discovery's acceptance host never observes Ordering cleanup authority,
    // and states that explicitly rather than leaving the nonoptional port
    // undefined (#7222).
    const orderingServices = orderingModule.createServices(pools.ordering, {
      inventoryCleanupAuthority: { kind: "not-mounted" },
    });
    discoveryServices = createDiscoveryServices(createProjectionAwarePool(pools.discovery));
    const mountedContexts = [
      {
        contextName: "catalog",
        module: catalogModule,
        services: catalogServices,
        pool: pools.catalog,
        projectionHandlerSets: catalogModule.projectionHandlerSets?.(catalogServices) ?? [],
      },
      {
        contextName: "checkout",
        mountRole: "source-only",
        module: checkoutModule,
        services: checkoutServices,
        pool: pools.checkout,
        projectionHandlerSets: [],
      },
      {
        contextName: "collections",
        mountRole: "source-only",
        module: collectionsModule,
        services: collectionsServices,
        pool: pools.collections,
        projectionHandlerSets: [],
      },
      {
        contextName: "identity",
        mountRole: "source-only",
        module: identityModule,
        services: identityServices,
        pool: pools.identity,
        projectionHandlerSets: [],
      },
      {
        contextName: "inventory",
        mountRole: "source-only",
        module: inventoryModule,
        services: inventoryServices,
        pool: pools.inventory,
        projectionHandlerSets: [],
      },
      {
        contextName: "marketplace",
        mountRole: "source-only",
        module: marketplaceModule,
        services: marketplaceServices,
        pool: pools.marketplace,
        projectionHandlerSets: [],
      },
      {
        contextName: "ordering",
        mountRole: "source-only",
        module: orderingModule,
        services: orderingServices,
        pool: pools.ordering,
        projectionHandlerSets: [],
      },
      {
        contextName: "discovery",
        module: discoveryModule,
        services: discoveryServices,
        pool: pools.discovery,
        projectionHandlerSets: discoveryModule.projectionHandlerSets?.(discoveryServices) ?? [],
      },
    ] as const;
    // No native host runs here, so its Catalog-sourced category group is applied by the incumbent's reference handlers.
    subscriptionRunners = resolveModuleSubscriptions(mountedContexts).map((runner) =>
      nativeHostReferenceRunner(runner, { target: pools.discovery, source: pools.catalog }),
    );
    projectionGroups = resolveModuleProjectionGroups(mountedContexts, subscriptionRunners);
    app = new Hono();
    app.route("/api/marketplace", buildDiscoveryApi(discoveryServices));
    // Catalog's Product Measure reaction waits while no profile exists. No item here uses this Blueprint.
    await catalogServices.productMeasureProfiles.seedProfiles(
      [
        {
          profileId: "pmp_harness_unmatched",
          key: "harness-unmatched",
          name: "Harness unmatched",
          matchBlueprintId: "bpr_harness_unmatched",
          unitLengthInches: 1,
          unitWidthInches: 1,
          unitHeightInches: 1,
          unitWeightOunces: 1,
          physicalFlags: [],
          stackBehavior: "stackable-height",
          confidence: "conservative-estimate",
        },
      ],
      context,
    );
    await sendCommand(catalogServices.displayTemplates.commandHandler, "catalog.display-template-dtp_search_default", {
      type: "CreateDisplayTemplate",
      displayTemplateId: "dtp_search_default" as never,
      key: "search-default",
      name: l10n("Search default"),
      description: l10n("Discovery acceptance publication identity"),
      target: { kind: "global" },
      priority: 0,
      titleTemplate: "{item.title}",
      subtitleTemplate: "{item.subtitle}",
    });
    await sendCommand(catalogServices.displayTemplates.commandHandler, "catalog.display-template-dtp_search_default", {
      type: "PublishDisplayTemplate",
    });
    await drainContextProcesses({ subscriptionRunners });
  });

  afterAll(async () => snapshots?.close());

  it.skipIf(process.env.DISCOVERY_LISTING_DETAIL_PARITY_BINARY === undefined)(
    "matches the mounted public listing detail read with the native fixed query",
    async () => {
      await proveListingDetail(process.env.DISCOVERY_LISTING_DETAIL_PARITY_BINARY!, pools.discovery, app);
    },
  );

  it("pins the category list query and wire contract against PostgreSQL", async () => {
    const root = {
      category_id: "cat_list_root",
      key: "cards",
      slug: "trading-cards",
      name: "Trading Cards",
      description: "Cards for collectors",
      status: "active",
      parent_category_id: null,
      parent_category: null,
      display_order: 40,
      item_count: 4,
      updated_at: "2026-02-04T00:10:11.123Z",
    };
    const child = {
      ...root,
      category_id: "cat_list_child",
      key: "singles",
      slug: "single-cards",
      name: "Singles",
      description: "Individual cards",
      parent_category_id: root.category_id,
      parent_category: { categoryId: root.category_id, name: root.name },
      display_order: 10,
      item_count: 2,
    };
    const archived = {
      ...child,
      category_id: "cat_list_archived",
      key: "old-singles",
      slug: "old-single-cards",
      status: "archived",
      display_order: 20,
    };
    const otherArchived = {
      ...archived,
      category_id: "cat_list_other_archived",
      key: "old-decks",
      slug: "old-decks",
      parent_category_id: "cat_list_other_root",
      parent_category: { categoryId: "cat_list_other_root", name: "Decks" },
      display_order: 30,
    };
    for (const row of [
      root,
      otherArchived,
      { ...child, category_id: "cat_list_zero", key: "empty", slug: "empty", display_order: 1, item_count: 0 },
      {
        ...child,
        category_id: "cat_list_negative",
        key: "negative",
        slug: "negative",
        display_order: 2,
        item_count: -1,
      },
      archived,
      child,
    ]) {
      await pools.discovery.query(
        `INSERT INTO discovery_categories
          (category_id, key, slug, name, description, status, parent_category_id, parent_category,
           display_order, item_count, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          row.category_id,
          row.key,
          row.slug,
          row.name,
          row.description,
          row.status,
          row.parent_category_id,
          row.parent_category,
          row.display_order,
          row.item_count,
          "2026-02-03T19:10:11.123-05:00",
        ],
      );
    }

    for (const [query, items] of [
      ["", [child, root]],
      ["?status=&parentCategoryId=", [child, root]],
      ["?status=active", [child, root]],
      ["?parentCategoryId=cat_list_root", [child]],
      ["?status=archived", [archived, otherArchived]],
      ["?status=archived&parentCategoryId=cat_list_root", [archived]],
      [
        "?status=archived&status=active&parentCategoryId=cat_list_root&parentCategoryId=cat_list_other_root",
        [archived],
      ],
      ["?status=&status=archived&parentCategoryId=&parentCategoryId=cat_list_root", [child, root]],
      ["?status=Active", []],
      ["?status=%20", []],
      ["?status=archived&parentCategoryId=cat_list_missing", []],
      ["?parentCategoryId=%20", []],
    ] as const) {
      const response = await app.request(`/api/marketplace/categories${query}`);
      expect(response.status, query).toBe(200);
      expect(response.headers.get("content-type"), query).toMatch(/^application\/json(?:;|$)/i);
      const body: unknown = await response.json();
      expect(body, query).toEqual({ items, total: items.length, count: items.length });
      const parityBinary = process.env.DISCOVERY_CATEGORY_LIST_PARITY_BINARY;
      if (parityBinary !== undefined) {
        const params = new URLSearchParams(query);
        const rust = await readRustCategoryList(parityBinary, pools.discovery, {
          status: params.get("status"),
          parentCategoryId: params.get("parentCategoryId"),
        });
        expect(rust, query).toEqual(body);
      }
    }
  });

  it.skipIf(process.env.DISCOVERY_CATEGORY_DETAIL_PARITY_BINARY === undefined)(
    "matches native category detail winners and not-found responses against PostgreSQL",
    async () => {
      const executable = process.env.DISCOVERY_CATEGORY_DETAIL_PARITY_BINARY;
      if (!executable) throw new Error("Missing category detail parity executable.");
      const root = {
        category_id: "root-id",
        key: "root",
        slug: "cards",
        name: "Cards",
        description: "Collectibles",
        status: "active",
        parent_category_id: null,
        parent_category: null,
        display_order: 42,
        item_count: 5,
        updated_at: "2026-02-04T00:10:11.123Z",
      };
      const child = {
        ...root,
        category_id: "cards",
        key: "singles",
        slug: "old singles",
        name: "Singles",
        parent_category_id: root.category_id,
        parent_category: { categoryId: root.category_id, name: root.name },
        status: "archived",
        display_order: 3,
        item_count: 2,
      };
      const zero = { ...root, category_id: "zero-id", key: "zero", slug: "zero", item_count: 0 };
      const negative = { ...root, category_id: "negative-id", key: "negative", slug: "negative", item_count: -1 };
      for (const row of [child, zero, negative, root]) {
        await pools.discovery.query(
          `INSERT INTO discovery_categories
             (category_id, key, slug, name, description, status, parent_category_id, parent_category,
              display_order, item_count, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            row.category_id,
            row.key,
            row.slug,
            row.name,
            row.description,
            row.status,
            row.parent_category_id,
            row.parent_category,
            row.display_order,
            row.item_count,
            "2026-02-03T19:10:11.123-05:00",
          ],
        );
      }
      for (const [kind, from, id, to] of [
        ["category", "by-old-id", "cards", "stale-slug"],
        ["category", "by-target", "stale-id", "cards"],
        ["category", "cards", "negative-id", "negative"],
        ["category", "root-id", "cards", "old singles"],
        ["category", "zero", "cards", "old singles"],
        ["category", "negative-id", "root-id", "cards"],
        ["item", "not-category", "root-id", "cards"],
      ]) {
        await pools.discovery.query(
          "INSERT INTO discovery_slug_redirects (entity_kind, slug, entity_id, target_slug) VALUES ($1,$2,$3,$4)",
          [kind, from, id, to],
        );
      }
      const cases = [
        ["cards", root],
        ["root-id", root],
        ["old%20singles", child],
        ["by-old-id", child],
        ["by-target", root],
        ["zero", null],
        ["negative-id", null],
        ["missing", null],
        ["not-category", null],
        ["Cards", null],
        ["%20cards", null],
      ] as const;
      let compared = 0;
      for (const [segment, expected] of cases) {
        const response = await app.request(`/api/marketplace/categories/${segment}`);
        expect(response.headers.get("location"), segment).toBeNull();
        const wire = {
          status: response.status,
          contentType: response.headers.get("content-type"),
          body: await response.json(),
        };
        expect(wire, segment).toEqual({
          status: expected ? 200 : 404,
          contentType: "application/json",
          body: expected ?? { error: { code: "not_found", message: "Category not found." } },
        });
        expect(await readRustCategoryDetail(executable, pools.discovery, decodeURIComponent(segment)), segment).toEqual(
          wire,
        );
        compared++;
      }
      expect(compared).toBe(cases.length);
    },
  );

  it("pins exact cross-tier relevance order against PostgreSQL", async () => {
    await seedSearchIndexRegressionFixture();

    // Localized text folds into C: these are A+C, B+C, C+D, and C-only
    // match sets, not a literal title-subtitle-description-tag weight map.
    const response = await app.request("/api/marketplace/items?search=ember&includeTotal=true");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      "cat_search_01_title",
      "cat_search_02_subtitle",
      "cat_search_03_description",
      "cat_search_04_tag",
    ]);
  });

  it("removes archived and legacy retired items with their facet and category contributions against PostgreSQL", async () => {
    const handlers = await seedSearchIndexRegressionFixture();
    const search = async () => {
      const response = await app.request("/api/marketplace/items?search=ember&includeTotal=true");
      expect(response.status).toBe(200);
      return response.json();
    };

    const beforeArchive = await search();
    expect(beforeArchive.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      "cat_search_01_title",
      "cat_search_02_subtitle",
      "cat_search_03_description",
      "cat_search_04_tag",
    ]);
    expect(beforeArchive.facets).toEqual([
      {
        id: "fld_search_finish",
        kind: "field",
        label: "Finish",
        values: [
          { id: "glossy", label: "Glossy", count: 1, selected: false },
          { id: "matte", label: "Matte", count: 1, selected: false },
          { id: "plain", label: "Plain", count: 1, selected: false },
          { id: "textured", label: "Textured", count: 1, selected: false },
        ],
      },
    ]);
    expect(beforeArchive.category_counts).toEqual([
      { slug: "north-cards-cat-search-north-kpkmwg", count: 2 },
      { slug: "south-cards-cat-search-south-egigli", count: 2 },
    ]);
    expect(await loadSearchIndexRow("cat_search_01_title")).toMatchObject({ catalog_item_id: "cat_search_01_title" });

    await handlers["catalog.catalog-item.archived"]!(
      projectionEvent("catalog.catalog-item.archived", {}, "catalog.item-cat_search_01_title", 40),
    );

    const beforeRetire = await search();
    expect(beforeRetire.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      "cat_search_02_subtitle",
      "cat_search_03_description",
      "cat_search_04_tag",
    ]);
    expect(beforeRetire.facets).toEqual([
      {
        id: "fld_search_finish",
        kind: "field",
        label: "Finish",
        values: [
          { id: "matte", label: "Matte", count: 1, selected: false },
          { id: "plain", label: "Plain", count: 1, selected: false },
          { id: "textured", label: "Textured", count: 1, selected: false },
        ],
      },
    ]);
    expect(beforeRetire.category_counts).toEqual([
      { slug: "north-cards-cat-search-north-kpkmwg", count: 1 },
      { slug: "south-cards-cat-search-south-egigli", count: 2 },
    ]);
    expect(await loadSearchIndexRow("cat_search_01_title")).toBeUndefined();
    expect(await loadSearchIndexRow("cat_search_02_subtitle")).toMatchObject({
      catalog_item_id: "cat_search_02_subtitle",
    });

    await handlers["catalog.catalog-item.retired"]!(
      projectionEvent("catalog.catalog-item.retired", {}, "catalog.item-cat_search_02_subtitle", 41),
    );

    const afterRetire = await search();
    expect(afterRetire.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      "cat_search_03_description",
      "cat_search_04_tag",
    ]);
    expect(afterRetire.facets).toEqual([
      {
        id: "fld_search_finish",
        kind: "field",
        label: "Finish",
        values: [
          { id: "plain", label: "Plain", count: 1, selected: false },
          { id: "textured", label: "Textured", count: 1, selected: false },
        ],
      },
    ]);
    expect(afterRetire.category_counts).toEqual([{ slug: "south-cards-cat-search-south-egigli", count: 2 }]);
    expect(await loadSearchIndexRow("cat_search_02_subtitle")).toBeUndefined();
  });

  it("pins the complete zero-result response with and without totals against PostgreSQL", async () => {
    await seedSearchIndexRegressionFixture();

    for (const includeTotal of [true, false]) {
      const response = await app.request(
        `/api/marketplace/items?search=quartz${includeTotal ? "&includeTotal=true" : ""}`,
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        items: [],
        facets: [],
        category_counts: [],
        total: includeTotal ? 0 : null,
        count: 0,
        nextCursor: null,
        retrievalMode: "lexical",
        lexicalCount: includeTotal ? 0 : null,
        queryHash: expect.any(String),
        resultSetKey: expect.any(String),
      });
      expect(body.queryHash.length).toBeGreaterThan(0);
      expect(body.resultSetKey.length).toBeGreaterThan(0);
    }
  });

  it("narrows tag, blueprint, and category filters independently against PostgreSQL", async () => {
    await seedSearchIndexRegressionFixture();
    const searchIds = async (filter = "") => {
      const response = await app.request(`/api/marketplace/items?search=ember&includeTotal=true${filter}`);
      expect(response.status).toBe(200);
      const body = await response.json();
      return body.items.map((item: { catalog_item_id: string }) => item.catalog_item_id);
    };

    const unfiltered = await searchIds();
    expect(unfiltered).toEqual([
      "cat_search_01_title",
      "cat_search_02_subtitle",
      "cat_search_03_description",
      "cat_search_04_tag",
    ]);
    // Tag containment is case-sensitive; category is the stored slug, not its name.
    const filters = [
      { query: "&tag=Featured", ids: ["cat_search_01_title", "cat_search_03_description"] },
      { query: "&blueprintId=bpr_search_standard", ids: ["cat_search_01_title", "cat_search_02_subtitle"] },
      {
        query: "&category=south-cards-cat-search-south-egigli",
        ids: ["cat_search_03_description", "cat_search_04_tag"],
      },
    ];
    for (const filter of filters) {
      const filtered = await searchIds(filter.query);
      expect(filtered, filter.query).toEqual(filter.ids);
      expect(unfiltered.length).toBeGreaterThan(filtered.length);
    }
  });

  it("indexes catalog facts into discovery search and item detail slices", async () => {
    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${itemSeed.dimensionId}`, {
      type: "CreateDimension",
      dimensionId: itemSeed.dimensionId as never,
      key: "condition",
      name: l10n("Condition"),
      description: l10n("Card condition"),
    });

    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${itemSeed.dimensionId}`, {
      type: "AddOption",
      optionId: itemSeed.optionId as never,
      code: "near-mint",
      label: l10n("Near Mint"),
      numericValue: null,
    });

    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${itemSeed.dimensionId}`, {
      type: "ActivateDimension",
    });

    await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${itemSeed.fieldId}`, {
      type: "CreateField",
      fieldId: itemSeed.fieldId as never,
      key: "card-name",
      name: l10n("Card Name"),
      description: l10n("The printed card name"),
      valueType: "string",
      behavior: { filterable: true, searchable: true, sortable: true },
    });

    await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${itemSeed.fieldId}`, {
      type: "ActivateField",
    });

    await sendCommand(catalogServices.categories.commandHandler, `catalog.category-${itemSeed.categoryId}`, {
      type: "CreateCategory",
      categoryId: itemSeed.categoryId as never,
      key: "pokemon",
      name: l10n("Pokemon"),
      description: l10n("Pokemon cards"),
      displayOrder: 0,
    });

    await sendCommand(catalogServices.categories.commandHandler, `catalog.category-${itemSeed.categoryId}`, {
      type: "PublishCategory",
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${itemSeed.blueprintId}`, {
      type: "CreateBlueprint",
      blueprintId: itemSeed.blueprintId as never,
      key: "card",
      name: l10n("Pokemon Card"),
      description: l10n("A tradable card"),
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${itemSeed.blueprintId}`, {
      type: "SetBlueprintFields",
      fieldRules: [{ fieldId: itemSeed.fieldId as never, required: true }],
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${itemSeed.blueprintId}`, {
      type: "SetBlueprintDimensions",
      dimensionRules: [
        {
          dimensionId: itemSeed.dimensionId as never,
          required: true,
          allowedOptionIds: [itemSeed.optionId as never],
        },
      ],
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${itemSeed.blueprintId}`, {
      type: "SetBlueprintProductResolutionRules",
      canonicalDimensionOrder: [itemSeed.dimensionId as never],
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${itemSeed.blueprintId}`, {
      type: "PublishBlueprint",
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.itemId}`, {
      type: "CreateCatalogItem",
      itemId: itemSeed.itemId as never,
      languageCode: "en",
      title: l10n("Charizard"),
      subtitle: l10n("Base Set"),
      description: l10n("Classic fire-breathing favorite"),
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.itemId}`, {
      type: "AssignBlueprintToCatalogItem",
      blueprintId: itemSeed.blueprintId as never,
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.itemId}`, {
      type: "SetCatalogItemFieldValue",
      fieldId: itemSeed.fieldId as never,
      value: l10n("Charizard"),
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.itemId}`, {
      type: "AssignCatalogItemToCategory",
      categoryId: itemSeed.categoryId as never,
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.itemId}`, {
      type: "SetCatalogItemTags",
      tags: ["fire", "vintage"],
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.itemId}`, {
      type: "SetCatalogItemImageUrls",
      imageUrls: ["https://images.example/charizard.png"],
    });

    await drainContextProcesses({ subscriptionRunners });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.itemId}`, {
      type: "PublishCatalogItem",
    });

    await drainContextProcesses({
      subscriptionRunners,
    });

    const searchResponse = await app.request("/api/marketplace/items?search=charizard&includeTotal=true");
    expect(searchResponse.status).toBe(200);
    const searchBody = await searchResponse.json();
    expect(searchBody.total).toBe(1);
    expect(searchBody.items[0].title).toBe("Charizard");
    expect(searchBody.facets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: itemSeed.dimensionId,
          kind: "dimension",
          label: "Condition",
          values: expect.arrayContaining([
            expect.objectContaining({
              id: itemSeed.optionId,
              label: "Near Mint",
              count: 1,
            }),
          ]),
        }),
        expect.objectContaining({
          id: itemSeed.fieldId,
          kind: "field",
          label: "Card Name",
          values: expect.arrayContaining([
            expect.objectContaining({
              id: "charizard",
              label: "Charizard",
              count: 1,
            }),
          ]),
        }),
      ]),
    );

    const fieldFilterResponse = await app.request(
      `/api/marketplace/items?field.${itemSeed.fieldId}=charizard&includeTotal=true`,
    );
    expect(fieldFilterResponse.status).toBe(200);
    const fieldFilterBody = await fieldFilterResponse.json();
    expect(fieldFilterBody.total).toBe(1);
    expect(fieldFilterBody.items[0].catalog_item_id).toBe(itemSeed.itemId);
    expect(
      fieldFilterBody.facets
        .find((facet: { id: string }) => facet.id === itemSeed.fieldId)
        .values.find((value: { id: string }) => value.id === "charizard").selected,
    ).toBe(true);

    const dimensionFilterResponse = await app.request(
      `/api/marketplace/items?dimension.${itemSeed.dimensionId}=${itemSeed.optionId}&includeTotal=true`,
    );
    expect(dimensionFilterResponse.status).toBe(200);
    const dimensionFilterBody = await dimensionFilterResponse.json();
    expect(dimensionFilterBody.total).toBe(1);
    expect(dimensionFilterBody.items[0].catalog_item_id).toBe(itemSeed.itemId);
    expect(
      dimensionFilterBody.facets
        .find((facet: { id: string }) => facet.id === itemSeed.dimensionId)
        .values.find((value: { id: string }) => value.id === itemSeed.optionId).selected,
    ).toBe(true);

    const detailResponse = await app.request(`/api/marketplace/items/${itemSeed.itemId}`);
    expect(detailResponse.status).toBe(200);
    const detailBody = await detailResponse.json();
    expect(detailBody.title).toBe("Charizard");
    expect(detailBody.blueprint.name).toBe("Pokemon Card");
    expect(detailBody.categories[0].name).toBe("Pokemon");

    const categoryResponse = await app.request("/api/marketplace/categories");
    expect(categoryResponse.status).toBe(200);
    const categoryBody = await categoryResponse.json();
    expect(categoryBody.items[0].item_count).toBe(1);

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.japaneseItemId}`, {
      type: "CreateCatalogItem",
      itemId: itemSeed.japaneseItemId as never,
      languageCode: "ja",
      title: l10n("Charizard", { ja: "リザードン" }),
      subtitle: l10n("Japanese Base Set"),
      description: l10n("Japanese printed Charizard"),
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.japaneseItemId}`, {
      type: "AssignBlueprintToCatalogItem",
      blueprintId: itemSeed.blueprintId as never,
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.japaneseItemId}`, {
      type: "SetCatalogItemFieldValue",
      fieldId: itemSeed.fieldId as never,
      value: "リザードン",
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.japaneseItemId}`, {
      type: "AssignCatalogItemToCategory",
      categoryId: itemSeed.categoryId as never,
    });
    await drainContextProcesses({ subscriptionRunners });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemSeed.japaneseItemId}`, {
      type: "PublishCatalogItem",
    });

    await drainContextProcesses({
      subscriptionRunners,
    });

    const japaneseSearchResponse = await app.request(
      "/api/marketplace/items?search=%E3%83%AA%E3%82%B6%E3%83%BC%E3%83%89%E3%83%B3&includeTotal=true",
    );
    expect(japaneseSearchResponse.status).toBe(200);
    const japaneseSearchBody = await japaneseSearchResponse.json();
    expect(japaneseSearchBody.total).toBe(1);
    expect(japaneseSearchBody.items[0].catalog_item_id).toBe(itemSeed.japaneseItemId);
    expect(japaneseSearchBody.items[0].language_code).toBe("ja");

    const languageFilterResponse = await app.request("/api/marketplace/items?language=ja");
    expect(languageFilterResponse.status).toBe(200);
    const languageFilterBody = await languageFilterResponse.json();
    expect(languageFilterBody.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      itemSeed.japaneseItemId,
    ]);
  });

  it("indexes hierarchical reference data for search, facets, and item detail", async () => {
    const expansionFieldId = "fld_expansion";
    const blueprintId = "bpr_reference_card";
    const itemId = "cat_azumarill_ex";
    const manufacturerReferenceId = "ref_pokemon_company";
    const productLineReferenceId = "ref_pokemon_tcg";
    const seriesReferenceId = "ref_mega_evolution";
    const expansionReferenceId = "ref_ascended_heroes";

    await sendCommand(
      catalogServices.referenceData.referenceRecordCommandHandler,
      `catalog.reference-record-${manufacturerReferenceId}`,
      {
        type: "CreateReferenceRecord",
        referenceRecordId: manufacturerReferenceId as never,
        typeKey: "manufacturer",
        key: "pokemon-company",
        name: l10n("The Pokemon Company"),
        attributes: {},
        relationships: [],
      },
    );
    await sendCommand(
      catalogServices.referenceData.referenceRecordCommandHandler,
      `catalog.reference-record-${productLineReferenceId}`,
      {
        type: "CreateReferenceRecord",
        referenceRecordId: productLineReferenceId as never,
        typeKey: "product-line",
        key: "pokemon-tcg",
        name: l10n("Pokemon TCG"),
        attributes: {},
        relationships: [{ relationshipType: "manufacturer", referenceId: manufacturerReferenceId as never }],
      },
    );
    await sendCommand(
      catalogServices.referenceData.referenceRecordCommandHandler,
      `catalog.reference-record-${seriesReferenceId}`,
      {
        type: "CreateReferenceRecord",
        referenceRecordId: seriesReferenceId as never,
        typeKey: "series",
        key: "mega-evolution",
        name: l10n("Mega Evolution"),
        attributes: {},
        relationships: [{ relationshipType: "part-of", referenceId: productLineReferenceId as never }],
      },
    );
    await sendCommand(
      catalogServices.referenceData.referenceRecordCommandHandler,
      `catalog.reference-record-${expansionReferenceId}`,
      {
        type: "CreateReferenceRecord",
        referenceRecordId: expansionReferenceId as never,
        typeKey: "expansion",
        key: "ascended-heroes",
        name: l10n("Ascended Heroes"),
        attributes: {
          "card-count": 217,
          "release-date": "2026-01-30",
          abbr: "ASC",
          "source-id": "me02.5",
        },
        relationships: [{ relationshipType: "part-of-series", referenceId: seriesReferenceId as never }],
      },
    );

    await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${expansionFieldId}`, {
      type: "CreateField",
      fieldId: expansionFieldId as never,
      key: "expansion",
      name: l10n("Expansion"),
      description: l10n("Card expansion"),
      valueType: "reference",
      behavior: { filterable: true, searchable: true, sortable: false },
    });
    await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${expansionFieldId}`, {
      type: "ActivateField",
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${blueprintId}`, {
      type: "CreateBlueprint",
      blueprintId: blueprintId as never,
      key: "reference-card",
      name: l10n("Reference Card"),
      description: l10n("Reference-enriched card"),
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${blueprintId}`, {
      type: "SetBlueprintFields",
      fieldRules: [{ fieldId: expansionFieldId as never, required: true }],
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${blueprintId}`, {
      type: "PublishBlueprint",
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemId}`, {
      type: "CreateCatalogItem",
      itemId: itemId as never,
      title: l10n("Azumarill ex"),
      subtitle: l10n("084"),
      description: l10n("Azumarill ex card"),
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemId}`, {
      type: "AssignBlueprintToCatalogItem",
      blueprintId: blueprintId as never,
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemId}`, {
      type: "SetCatalogItemFieldValue",
      fieldId: expansionFieldId as never,
      value: { referenceId: expansionReferenceId },
    });
    await drainContextProcesses({ subscriptionRunners });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${itemId}`, {
      type: "PublishCatalogItem",
    });

    await drainContextProcesses({
      subscriptionRunners,
    });

    const seriesSearchResponse = await app.request("/api/marketplace/items?search=mega%20evolution&includeTotal=true");
    expect(seriesSearchResponse.status).toBe(200);
    const seriesSearchBody = await seriesSearchResponse.json();
    expect(seriesSearchBody.total).toBe(1);
    expect(seriesSearchBody.items[0].catalog_item_id).toBe(itemId);

    const productLineSearchResponse = await app.request(
      "/api/marketplace/items?search=pokemon%20tcg&includeTotal=true",
    );
    expect(productLineSearchResponse.status).toBe(200);
    const productLineSearchBody = await productLineSearchResponse.json();
    expect(productLineSearchBody.total).toBe(1);
    expect(productLineSearchBody.items[0].catalog_item_id).toBe(itemId);

    expect(productLineSearchBody.facets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "expansion",
          kind: "reference",
          label: "Expansion",
          values: expect.arrayContaining([
            expect.objectContaining({
              id: expansionReferenceId,
              label: "Ascended Heroes",
              count: 1,
            }),
          ]),
        }),
        expect.objectContaining({
          id: "series",
          kind: "reference",
          label: "Series",
          values: expect.arrayContaining([
            expect.objectContaining({
              id: seriesReferenceId,
              label: "Mega Evolution",
              count: 1,
            }),
          ]),
        }),
        expect.objectContaining({
          id: "product-line",
          kind: "reference",
          label: "Product Line",
          values: expect.arrayContaining([
            expect.objectContaining({
              id: productLineReferenceId,
              label: "Pokemon TCG",
              count: 1,
            }),
          ]),
        }),
      ]),
    );

    const expansionFilterResponse = await app.request(
      `/api/marketplace/items?field.${expansionFieldId}=${expansionReferenceId}&includeTotal=true`,
    );
    expect(expansionFilterResponse.status).toBe(200);
    const expansionFilterBody = await expansionFilterResponse.json();
    expect(expansionFilterBody.total).toBe(1);
    expect(expansionFilterBody.items[0].catalog_item_id).toBe(itemId);

    const seriesFilterResponse = await app.request(
      `/api/marketplace/items?field.${expansionFieldId}:series=${seriesReferenceId}&includeTotal=true`,
    );
    expect(seriesFilterResponse.status).toBe(200);
    const seriesFilterBody = await seriesFilterResponse.json();
    expect(seriesFilterBody.total).toBe(1);
    expect(seriesFilterBody.items[0].catalog_item_id).toBe(itemId);

    const referenceExpansionFilterResponse = await app.request(
      `/api/marketplace/items?reference.expansion=${expansionReferenceId}&includeTotal=true`,
    );
    expect(referenceExpansionFilterResponse.status).toBe(200);
    const referenceExpansionFilterBody = await referenceExpansionFilterResponse.json();
    expect(referenceExpansionFilterBody.total).toBe(1);
    expect(referenceExpansionFilterBody.items[0].catalog_item_id).toBe(itemId);
    expect(
      referenceExpansionFilterBody.facets
        .find((facet: { id: string; kind: string }) => facet.id === "expansion" && facet.kind === "reference")
        .values.find((value: { id: string }) => value.id === expansionReferenceId).selected,
    ).toBe(true);

    const referenceSeriesFilterResponse = await app.request(
      `/api/marketplace/items?reference.series=${seriesReferenceId}&includeTotal=true`,
    );
    expect(referenceSeriesFilterResponse.status).toBe(200);
    const referenceSeriesFilterBody = await referenceSeriesFilterResponse.json();
    expect(referenceSeriesFilterBody.total).toBe(1);
    expect(referenceSeriesFilterBody.items[0].catalog_item_id).toBe(itemId);

    const referenceProductLineFilterResponse = await app.request(
      `/api/marketplace/items?reference.product-line=${productLineReferenceId}&includeTotal=true`,
    );
    expect(referenceProductLineFilterResponse.status).toBe(200);
    const referenceProductLineFilterBody = await referenceProductLineFilterResponse.json();
    expect(referenceProductLineFilterBody.total).toBe(1);
    expect(referenceProductLineFilterBody.items[0].catalog_item_id).toBe(itemId);

    const detailResponse = await app.request(`/api/marketplace/items/${itemId}`);
    expect(detailResponse.status).toBe(200);
    const detailBody = await detailResponse.json();
    expect(detailBody.field_values[0].reference).toMatchObject({
      referenceId: expansionReferenceId,
      name: "Ascended Heroes",
      attributes: { "card-count": 217, abbr: "ASC" },
      relationships: [
        {
          relationshipType: "part-of-series",
          reference: {
            referenceId: seriesReferenceId,
            name: "Mega Evolution",
            relationships: [
              {
                relationshipType: "part-of",
                reference: {
                  referenceId: productLineReferenceId,
                  name: "Pokemon TCG",
                  relationships: [
                    {
                      relationshipType: "manufacturer",
                      reference: {
                        referenceId: manufacturerReferenceId,
                        name: "The Pokemon Company",
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    });

    await sendCommand(
      catalogServices.referenceData.referenceRecordCommandHandler,
      `catalog.reference-record-${productLineReferenceId}`,
      {
        type: "ReviseReferenceRecord",
        typeKey: "product-line",
        key: "pokemon-tcg",
        name: l10n("Pokemon Trading Card Game"),
        attributes: {},
        relationships: [{ relationshipType: "manufacturer", referenceId: manufacturerReferenceId as never }],
      },
    );

    await drainContextProcesses({
      subscriptionRunners,
    });

    const updatedSearchResponse = await app.request(
      "/api/marketplace/items?search=trading%20card%20game&includeTotal=true",
    );
    expect(updatedSearchResponse.status).toBe(200);
    const updatedSearchBody = await updatedSearchResponse.json();
    expect(updatedSearchBody.total).toBe(1);
    expect(updatedSearchBody.items[0].catalog_item_id).toBe(itemId);
  });

  it("projects conditional product resolution rules and sealed products into item detail payloads", async () => {
    const ids = {
      categoryId: "cat_pokemon",
      formDimensionId: "dim_form",
      formRawOptionId: "chc_form_raw",
      conditionDimensionId: "dim_condition",
      conditionPristineOptionId: "chc_condition_pristine",
      conditionMintOptionId: "chc_condition_mint",
      conditionNearMintOptionId: "chc_condition_near_mint",
      conditionExcellentOptionId: "chc_condition_excellent",
      conditionGoodOptionId: "chc_condition_good",
      conditionPoorOptionId: "chc_condition_poor",
      conditionDamagedOptionId: "chc_condition_damaged",
      cardBlueprintId: "bpr_card_single",
      sealedBlueprintId: "bpr_sealed",
      nameFieldId: "fld_name",
      setFieldId: "fld_set",
      packCountFieldId: "fld_pack_count",
      cardItemId: "cat_charizard",
      sealedItemId: "cat_etb",
    };

    await sendCommand(catalogServices.categories.commandHandler, `catalog.category-${ids.categoryId}`, {
      type: "CreateCategory",
      categoryId: ids.categoryId as never,
      key: "pokemon",
      name: l10n("Pokemon"),
      description: l10n("Pokemon items"),
      displayOrder: 0,
    });
    await sendCommand(catalogServices.categories.commandHandler, `catalog.category-${ids.categoryId}`, {
      type: "PublishCategory",
    });

    for (const field of [
      { fieldId: ids.nameFieldId, key: "card-name", name: "Card Name", valueType: "localized_text" as const },
      { fieldId: ids.setFieldId, key: "set-name", name: "Set Name", valueType: "string" as const },
      { fieldId: ids.packCountFieldId, key: "pack-count", name: "Pack Count", valueType: "number" as const },
    ]) {
      await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${field.fieldId}`, {
        type: "CreateField",
        fieldId: field.fieldId as never,
        key: field.key,
        name: l10n(field.name),
        description: l10n(field.name),
        valueType: field.valueType,
        behavior: { filterable: true, searchable: true, sortable: true },
      });
      await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${field.fieldId}`, {
        type: "ActivateField",
      });
    }

    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${ids.formDimensionId}`, {
      type: "CreateDimension",
      dimensionId: ids.formDimensionId as never,
      key: "form",
      name: l10n("Form"),
      description: l10n("Card form"),
    });
    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${ids.formDimensionId}`, {
      type: "AddOption",
      optionId: ids.formRawOptionId as never,
      code: "raw",
      label: l10n("Raw"),
      numericValue: null,
    });
    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${ids.formDimensionId}`, {
      type: "ActivateDimension",
    });

    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${ids.conditionDimensionId}`, {
      type: "CreateDimension",
      dimensionId: ids.conditionDimensionId as never,
      key: "condition",
      name: l10n("Condition"),
      description: l10n("Card condition"),
      valueKind: "ordered",
    });
    for (const option of [
      { optionId: ids.conditionPristineOptionId, code: "pristine", label: "Pristine", numericValue: 7 },
      { optionId: ids.conditionMintOptionId, code: "mint", label: "Mint", numericValue: 6 },
      { optionId: ids.conditionNearMintOptionId, code: "near-mint", label: "Near Mint", numericValue: 5 },
      { optionId: ids.conditionExcellentOptionId, code: "excellent", label: "Excellent", numericValue: 4 },
      { optionId: ids.conditionGoodOptionId, code: "good", label: "Good", numericValue: 3 },
      { optionId: ids.conditionPoorOptionId, code: "poor", label: "Poor", numericValue: 2 },
      { optionId: ids.conditionDamagedOptionId, code: "damaged", label: "Damaged", numericValue: 1 },
    ]) {
      await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${ids.conditionDimensionId}`, {
        type: "AddOption",
        optionId: option.optionId as never,
        code: option.code,
        label: l10n(option.label),
        numericValue: option.numericValue,
      });
    }
    await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${ids.conditionDimensionId}`, {
      type: "ActivateDimension",
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.cardBlueprintId}`, {
      type: "CreateBlueprint",
      blueprintId: ids.cardBlueprintId as never,
      key: "pokemon-card-single",
      name: l10n("Pokemon Card Single"),
      description: l10n("Single card blueprint"),
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.cardBlueprintId}`, {
      type: "SetBlueprintFields",
      fieldRules: [
        { fieldId: ids.nameFieldId as never, required: true },
        { fieldId: ids.setFieldId as never, required: true },
      ],
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.cardBlueprintId}`, {
      type: "SetBlueprintDimensions",
      dimensionRules: [
        { dimensionId: ids.formDimensionId as never, required: true, allowedOptionIds: [ids.formRawOptionId as never] },
        {
          dimensionId: ids.conditionDimensionId as never,
          required: true,
          allowedOptionIds: [
            ids.conditionDamagedOptionId as never,
            ids.conditionExcellentOptionId as never,
            ids.conditionGoodOptionId as never,
            ids.conditionMintOptionId as never,
            ids.conditionNearMintOptionId as never,
            ids.conditionPoorOptionId as never,
            ids.conditionPristineOptionId as never,
          ],
          appliesWhen: [{ dimensionId: ids.formDimensionId as never, optionIds: [ids.formRawOptionId as never] }],
        },
      ],
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.cardBlueprintId}`, {
      type: "SetBlueprintProductResolutionRules",
      canonicalDimensionOrder: [ids.formDimensionId as never, ids.conditionDimensionId as never],
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.cardBlueprintId}`, {
      type: "PublishBlueprint",
    });

    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.sealedBlueprintId}`, {
      type: "CreateBlueprint",
      blueprintId: ids.sealedBlueprintId as never,
      key: "pokemon-sealed-product",
      name: l10n("Pokemon Sealed Product"),
      description: l10n("Sealed product blueprint"),
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.sealedBlueprintId}`, {
      type: "SetBlueprintFields",
      fieldRules: [
        { fieldId: ids.setFieldId as never, required: true },
        { fieldId: ids.packCountFieldId as never, required: true },
      ],
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.sealedBlueprintId}`, {
      type: "SetBlueprintDimensions",
      dimensionRules: [],
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.sealedBlueprintId}`, {
      type: "SetBlueprintProductResolutionRules",
      canonicalDimensionOrder: [],
    });
    await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${ids.sealedBlueprintId}`, {
      type: "PublishBlueprint",
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.cardItemId}`, {
      type: "CreateCatalogItem",
      itemId: ids.cardItemId as never,
      title: l10n("Charizard"),
      subtitle: l10n("Base Set 4/102"),
      description: l10n("Classic single"),
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.cardItemId}`, {
      type: "AssignBlueprintToCatalogItem",
      blueprintId: ids.cardBlueprintId as never,
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.cardItemId}`, {
      type: "SetCatalogItemFieldValue",
      fieldId: ids.nameFieldId as never,
      value: l10n("Charizard"),
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.cardItemId}`, {
      type: "SetCatalogItemFieldValue",
      fieldId: ids.setFieldId as never,
      value: "Base Set",
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.cardItemId}`, {
      type: "AssignCatalogItemToCategory",
      categoryId: ids.categoryId as never,
    });
    await drainContextProcesses({ subscriptionRunners });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.cardItemId}`, {
      type: "PublishCatalogItem",
    });

    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.sealedItemId}`, {
      type: "CreateCatalogItem",
      itemId: ids.sealedItemId as never,
      title: l10n("Twilight Masquerade ETB"),
      subtitle: l10n("Sealed product"),
      description: l10n("Sealed product"),
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.sealedItemId}`, {
      type: "AssignBlueprintToCatalogItem",
      blueprintId: ids.sealedBlueprintId as never,
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.sealedItemId}`, {
      type: "SetCatalogItemFieldValue",
      fieldId: ids.setFieldId as never,
      value: "Twilight Masquerade",
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.sealedItemId}`, {
      type: "SetCatalogItemFieldValue",
      fieldId: ids.packCountFieldId as never,
      value: 9,
    });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.sealedItemId}`, {
      type: "AssignCatalogItemToCategory",
      categoryId: ids.categoryId as never,
    });
    await drainContextProcesses({ subscriptionRunners });
    await sendCommand(catalogServices.items.commandHandler, `catalog.item-${ids.sealedItemId}`, {
      type: "PublishCatalogItem",
    });

    await drainContextProcesses({
      subscriptionRunners,
    });

    const cardResponse = await app.request(`/api/marketplace/items/${ids.cardItemId}`);
    expect(cardResponse.status).toBe(200);
    const cardBody = await cardResponse.json();
    const cardConditionDimension = cardBody.product_schema.dimensions.find(
      (dimension: { dimensionId: string }) => dimension.dimensionId === ids.conditionDimensionId,
    );
    expect(cardConditionDimension).toMatchObject({
      valueKind: "ordered",
      appliesWhen: [{ dimensionId: ids.formDimensionId, optionIds: [ids.formRawOptionId] }],
      allowedOptions: [
        { optionId: ids.conditionPristineOptionId, displayOrder: 0, numericValue: 7 },
        { optionId: ids.conditionMintOptionId, displayOrder: 1, numericValue: 6 },
        { optionId: ids.conditionNearMintOptionId, displayOrder: 2, numericValue: 5 },
        { optionId: ids.conditionExcellentOptionId, displayOrder: 3, numericValue: 4 },
        { optionId: ids.conditionGoodOptionId, displayOrder: 4, numericValue: 3 },
        { optionId: ids.conditionPoorOptionId, displayOrder: 5, numericValue: 2 },
        { optionId: ids.conditionDamagedOptionId, displayOrder: 6, numericValue: 1 },
      ],
    });

    const searchResponse = await app.request("/api/marketplace/items?includeTotal=true");
    expect(searchResponse.status).toBe(200);
    const searchBody = await searchResponse.json();
    const searchConditionFacet = searchBody.facets.find(
      (facet: { id: string }) => facet.id === ids.conditionDimensionId,
    );
    expect(searchConditionFacet.values.map((value: { label: string }) => value.label)).toEqual(
      cardConditionDimension.allowedOptions.map((option: { label: string }) => option.label),
    );

    const sealedResponse = await app.request(`/api/marketplace/items/${ids.sealedItemId}`);
    expect(sealedResponse.status).toBe(200);
    const sealedBody = await sealedResponse.json();
    expect(sealedBody.product_schema).toMatchObject({
      canonicalDimensionOrder: [],
      dimensions: [],
    });
  });

  it("can rebuild the search index idempotently", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, display_badges, status, updated_at)
       VALUES (
         'cat_test',
         'Test Card',
         '[{"kind":"rarity","label":"Rare"},{"kind":"number","label":"7/100"}]'::jsonb,
         'active',
         now()
       )`,
    );

    await rebuildSearchIndex();
    const firstBuild = await loadSearchIndexRow("cat_test");
    await rebuildSearchIndex();
    const secondBuild = await loadSearchIndexRow("cat_test");

    const result = await pools.discovery.query<{ count: string; display_badges: unknown }>(
      `SELECT display_badges, COUNT(*) OVER()::text AS count
       FROM discovery_search_items
       WHERE catalog_item_id = 'cat_test'`,
    );
    expect(Number(result.rows[0].count)).toBe(1);
    expect(result.rows[0].display_badges).toEqual([
      { kind: "rarity", label: "Rare" },
      { kind: "number", label: "7/100" },
    ]);
    expect(secondBuild).toEqual(firstBuild);
  });

  it("upgrades preexisting rows with the identity-term migration idempotently", async () => {
    await pools.discovery.query(`INSERT INTO discovery_search_items (catalog_item_id, title, status)
      VALUES ('cat_upgrade', 'Upgrade Card', 'active')`);
    await pools.discovery.query(`DROP TABLE discovery_search_item_identity_terms`);
    await pools.discovery.query(`DELETE FROM bounded_context_schema_migrations
      WHERE migration_id = '20261008_discovery_search_identity_terms'`);
    await bootstrapContextDatabase(discoveryModule, pools.discovery);
    await bootstrapContextDatabase(discoveryModule, pools.discovery);
    const indexes = await pools.discovery.query<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes
      WHERE tablename = 'discovery_search_item_identity_terms' ORDER BY indexname`);
    expect(indexes.rows.map((row) => row.indexdef).join("\n")).toContain("USING gin (term gin_trgm_ops)");
    expect(indexes.rows.map((row) => row.indexdef).join("\n")).toContain("USING btree (catalog_item_id, term)");
    expect(
      (await pools.discovery.query(`SELECT extversion FROM pg_extension WHERE extname = 'pg_trgm'`)).rows,
    ).toHaveLength(1);
    expect(
      (await pools.discovery.query(`SELECT title FROM discovery_search_items WHERE catalog_item_id = 'cat_upgrade'`))
        .rows,
    ).toEqual([{ title: "Upgrade Card" }]);
    expect((await pools.discovery.query(`SELECT * FROM discovery_search_item_identity_terms`)).rows).toEqual([]);
  });

  it("identity terms replace and clear through paired shadow cutover", async () => {
    const aliases = { fr: [{ aliasText: "Dracaufeu", aliasType: "official-equivalent" }] };
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items
      (catalog_item_id, title, status, resolved_aliases, category_ids) VALUES
      ('cat_revised', 'Old Name', 'active', $1, '["duplicate", "duplicate"]'),
      ('cat_withdrawn', 'Withdrawn Card', 'active', $1, '[]'),
      ('cat_archived', 'Archived Card', 'active', '{}', '[]'),
      ('cat_stable', 'Stable Card', 'active', '{}', '[]'),
      ('cat_empty', '東京', 'active', '{}', '[]'),
      ('cat_retired', 'Retired Card', 'retired', '{}', '[]')`,
      [JSON.stringify(aliases)],
    );
    await pools.discovery.query(`INSERT INTO discovery_search_product_contents
      (line_id, container_catalog_item_id, contained_catalog_item_id, content_type_id, content_search_text)
      VALUES ('population-content', 'cat_stable', 'cat_revised', 'content-card', 'stale contents')`);
    await rebuildSearchIndex();
    const vector = `[1,${Array.from({ length: 1_023 }, () => "0").join(",")}]`;
    await pools.discovery.query(
      `UPDATE discovery_search_items SET search_embedding = $1::halfvec(1024),
      embedding_model = 'fixture', embedding_updated_at = '2026-10-08T01:00:00Z'
      WHERE catalog_item_id IN ('cat_stable', 'cat_revised')`,
      [vector],
    );
    await pools.discovery.query(`UPDATE discovery_search_catalog_items SET title = 'Revised Name',
      resolved_aliases = '{}', category_ids = '["duplicate", "duplicate"]', updated_at = '2026-10-08T02:00:00Z'
      WHERE catalog_item_id = 'cat_revised'`);
    await pools.discovery.query(`UPDATE discovery_search_catalog_items SET resolved_aliases = '{}'
      WHERE catalog_item_id = 'cat_withdrawn'`);
    await pools.discovery.query(`UPDATE discovery_search_catalog_items SET status = 'archived'
      WHERE catalog_item_id = 'cat_archived'`);
    await pools.discovery.query(`INSERT INTO discovery_search_item_identity_terms VALUES ('cat_missing', 'orphan')`);
    const snapshot = async () => {
      const result = {};
      for (const table of [
        "discovery_search_items",
        "discovery_search_item_identity_terms",
        "discovery_search_catalog_items",
        "discovery_search_product_contents",
        "event_subscription_checkpoints",
      ]) {
        Object.assign(result, {
          [table]: (
            await pools.discovery.query(
              `SELECT to_jsonb(row) AS value FROM ${table} AS row ORDER BY to_jsonb(row)::text`,
            )
          ).rows,
        });
      }
      return result;
    };
    const before = await snapshot();
    await expect(
      rebuildSearchIndex({
        onShadowReady: async () => {
          throw new Error("interrupt before paired cutover");
        },
      }),
    ).rejects.toThrow("interrupt before paired cutover");
    expect(await snapshot()).toEqual(before);
    await rebuildSearchIndex();
    const verification = await verifyDiscoverySearchIdentityTerms(pools.discovery);
    const terms = await pools.discovery.query(
      `SELECT catalog_item_id, term FROM discovery_search_item_identity_terms ORDER BY catalog_item_id, term`,
    );
    expect(terms.rows).toEqual([
      { catalog_item_id: "cat_revised", term: "name" },
      { catalog_item_id: "cat_revised", term: "revised" },
      { catalog_item_id: "cat_stable", term: "card" },
      { catalog_item_id: "cat_stable", term: "stable" },
      { catalog_item_id: "cat_withdrawn", term: "card" },
      { catalog_item_id: "cat_withdrawn", term: "withdrawn" },
    ]);
    expect(
      (
        await pools.discovery.query(
          `SELECT search_embedding::text AS vector FROM discovery_search_items WHERE catalog_item_id = 'cat_stable'`,
        )
      ).rows,
    ).toEqual([{ vector }]);
    expect(
      (
        await pools.discovery.query(
          `SELECT search_embedding FROM discovery_search_items WHERE catalog_item_id = 'cat_revised'`,
        )
      ).rows,
    ).toEqual([{ search_embedding: null }]);
    expect(
      (
        await pools.discovery.query(
          `SELECT catalog_item_id FROM discovery_search_items WHERE catalog_item_id = 'cat_archived'`,
        )
      ).rows,
    ).toEqual([]);
    const pairedIndexes = await pools.discovery.query<{
      indexdef: string;
    }>(`SELECT pg_get_indexdef(indexrelid) AS indexdef FROM pg_index
      WHERE indrelid = 'discovery_search_item_identity_terms'::regclass AND indisvalid`);
    expect(pairedIndexes.rows.map((row) => row.indexdef).join("\n")).toContain("USING gin (term gin_trgm_ops)");
    await rebuildSearchIndex();
    expect(await verifyDiscoverySearchIdentityTerms(pools.discovery)).toEqual(verification);
  });

  it("a rejected stale refresh cannot restore withdrawn identity terms", async () => {
    await pools.discovery
      .query(`INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at, blueprint_id, resolved_aliases)
      VALUES ('cat_term_race', 'Original Card', 'active', '2026-10-08T01:00:00Z', 'bpr_race',
        '{"fr":[{"aliasText":"Dracaufeu","aliasType":"official-equivalent"}]}')`);
    await rebuildSearchIndex();
    let staleRead = false;
    let unblock!: () => void;
    let observed!: () => void;
    const read = new Promise<void>((resolve) => {
      observed = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const stale = withPgTransaction(pools.discovery, async (client) => {
      const handlers = buildDiscoverySearchItemProjectionHandlers({
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          const result = await client.query<Row>(sql, values);
          if (!staleRead && sql.includes("SELECT * FROM discovery_search_catalog_items")) {
            staleRead = true;
            observed();
            await resume;
          }
          return result;
        },
      });
      await handlers["catalog.blueprint.revised"]!(
        projectionEvent(
          "catalog.blueprint.revised",
          {
            name: l10n("Race Blueprint"),
          },
          "catalog.blueprint-bpr_race",
          1,
        ),
      );
    });
    await read;
    try {
      await withPgTransaction(pools.discovery, async (client) => {
        await client.query(`UPDATE discovery_search_catalog_items SET title = 'New Identity', resolved_aliases = '{}',
          updated_at = '2026-10-08T02:00:00Z' WHERE catalog_item_id = 'cat_term_race'`);
        await buildDiscoverySearchItemProjectionHandlers(client)["catalog.catalog-item.aliases-resolved"]!(
          projectionEvent(
            "catalog.catalog-item.aliases-resolved",
            { catalogItemId: "cat_term_race", aliasLanguageCode: "fr", aliases: [] },
            "catalog.item-cat_term_race",
            2,
          ),
        );
      });
    } finally {
      unblock();
    }
    await stale;
    expect(
      (await pools.discovery.query(`SELECT title FROM discovery_search_items WHERE catalog_item_id = 'cat_term_race'`))
        .rows,
    ).toEqual([{ title: "New Identity" }]);
    expect(
      (
        await pools.discovery.query(
          `SELECT term FROM discovery_search_item_identity_terms WHERE catalog_item_id = 'cat_term_race' ORDER BY term`,
        )
      ).rows,
    ).toEqual([{ term: "identity" }, { term: "new" }]);
    await verifyDiscoverySearchIdentityTerms(pools.discovery);
  });

  it("keeps serving the active Search Index while a complete shadow waits for cutover", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
       VALUES ('cat_serving', 'Serving Card', 'active', '2026-07-23T01:00:00.000Z')`,
    );
    await rebuildSearchIndex();
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
       VALUES ('cat_shadow', 'Shadow Card', 'active', '2026-07-23T01:01:00.000Z')`,
    );

    let announceShadowReady!: () => void;
    const shadowReady = new Promise<void>((resolve) => {
      announceShadowReady = resolve;
    });
    let releaseCutover!: () => void;
    const cutoverReleased = new Promise<void>((resolve) => {
      releaseCutover = resolve;
    });
    const rebuild = rebuildSearchIndex({
      onShadowReady: async () => {
        announceShadowReady();
        await cutoverReleased;
      },
    });

    await shadowReady;
    try {
      const response = await app.request("/api/marketplace/items?search=Serving");
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toContain("cat_serving");
    } finally {
      releaseCutover();
    }
    await rebuild;

    const response = await app.request("/api/marketplace/items?search=Shadow");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toContain("cat_shadow");
  });

  it("converges incremental projection and rebuild to the same Search Index row", async () => {
    const handlers = buildDiscoverySearchItemProjectionHandlers(pools.discovery);
    await handlers["catalog.catalog-item.created"]?.(
      projectionEvent(
        "catalog.catalog-item.created",
        {
          itemId: "cat_converges",
          title: l10n("Convergent Card"),
          subtitle: null,
          description: l10n("Built incrementally first"),
        },
        "catalog.item-cat_converges",
        1,
      ),
    );
    await handlers["catalog.catalog-item.published"]?.(
      projectionEvent("catalog.catalog-item.published", { blueprintId: null }, "catalog.item-cat_converges", 2),
    );

    const incremental = await loadSearchIndexRow("cat_converges");
    await rebuildSearchIndex();
    expect(await loadSearchIndexRow("cat_converges")).toEqual(incremental);
  });

  // The market projection and the search projection both refresh a live item's price and stock. A
  // search row written while a market transaction is still open must not keep the pre-market
  // signals in either commit order, whether the search write creates the row or rewrites it.
  it.each([
    ["new", "market"],
    ["new", "search"],
    ["existing", "market"],
    ["existing", "search"],
  ] as const)("keeps a %s search row's price and stock when the %s transaction commits first", async (row, first) => {
    const itemId = `cat_signal_race_${row}_${first}`;
    await pools.discovery.query(
      `INSERT INTO discovery_market_accounts (account_id) VALUES ('signal-race-seller') ON CONFLICT DO NOTHING`,
    );
    const list = (db: PgQueryable) =>
      db.query(
        `INSERT INTO discovery_market_listings
             (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
              price_currency_code, listing_stream_version, quantity_cap, supply_total_quantity, active_held_quantity,
              status, product_measure_snapshot)
           VALUES ($1, 'signal-race-seller', $1, $2, $2 || '::raw', '7.50', 'USD', 1, 3, 3, 0, 'active', '{}'::jsonb)`,
        [`lst_${itemId}`, itemId],
      );
    const publish = async (db: PgQueryable, globalPosition: number) => {
      const handlers = buildDiscoverySearchItemProjectionHandlers(db);
      if (globalPosition === 2)
        await handlers["catalog.catalog-item.created"]!(
          projectionEvent(
            "catalog.catalog-item.created",
            { itemId, title: l10n("Signal Race"), subtitle: null, description: l10n("Race") },
            `catalog.item-${itemId}`,
            1,
          ),
        );
      await handlers["catalog.catalog-item.published"]!(
        projectionEvent(
          "catalog.catalog-item.published",
          { blueprintId: null },
          `catalog.item-${itemId}`,
          globalPosition,
        ),
      );
    };
    const signals = async () =>
      (
        await pools.discovery.query(
          `SELECT lowest_price_amount::text AS price, lowest_price_currency_code AS currency, visible_quantity
               FROM discovery_search_items WHERE catalog_item_id = $1`,
          [itemId],
        )
      ).rows;
    if (row === "existing") {
      await list(pools.discovery);
      await publish(pools.discovery, 2);
      expect(await signals()).toEqual([{ price: "7.50", currency: "USD", visible_quantity: 3 }]);
    }
    // The market writer's side: a new buyer-visible listing or a price change, then its item's refresh.
    const market = async (db: PgQueryable) => {
      if (row === "new") await list(db);
      else
        await db.query("UPDATE discovery_market_listings SET price_amount = '5.00' WHERE listing_id = $1", [
          `lst_${itemId}`,
        ]);
      await refreshSearchIndexMarketSignals(db, itemId);
    };
    // The search writer's side: the item's first live row, or a rewrite of it.
    const search = (db: PgQueryable) => publish(db, row === "new" ? 2 : 3);
    const [open, then] = first === "market" ? [market, search] : [search, market];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let opened!: () => void;
    const wrote = new Promise<void>((resolve) => (opened = resolve));
    const firstTx = withPgTransaction(pools.discovery, async (db) => {
      await open(db);
      opened();
      await held;
    });
    await wrote;
    // The second writer either waits on the item's lock, as it must, or (without the lock) finishes
    // against the first writer's uncommitted state. Either way, commit the first writer next.
    const secondTx = withPgTransaction(pools.discovery, (db) => then(db));
    let secondDone = false;
    const second = secondTx.then(
      () => (secondDone = true),
      () => (secondDone = true),
    );
    let waited = false;
    try {
      for (let attempt = 0; attempt < 100 && !secondDone && !waited; attempt += 1) {
        const { rows } = await pools.discovery.query<{ waiting: boolean }>(
          `SELECT EXISTS (
               SELECT FROM pg_locks
               WHERE locktype = 'advisory' AND NOT granted AND objsubid = 1
                 AND ((classid::bigint << 32) | objid::bigint)
                   = hashtextextended('discovery-search-market-signals:' || $1::text, 0)
             ) AS waiting`,
          [itemId],
        );
        waited = rows[0]?.waiting === true;
        if (!waited) await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      release();
      await firstTx;
      await second;
    }
    await secondTx;
    expect(await signals()).toEqual([{ price: row === "new" ? "7.50" : "5.00", currency: "USD", visible_quantity: 3 }]);
    expect(waited).toBe(true);
  });

  it("does not carry an old halfvec under a revised embedding content hash", async () => {
    const handlers = buildDiscoverySearchItemProjectionHandlers(pools.discovery);
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
       VALUES ('cat_embedding_identity', 'Original Embedded Title', 'active', '2026-07-23T01:30:00.000Z')`,
    );
    await rebuildSearchIndex();

    const original = await pools.discovery.query<{ embedded_text_hash: string }>(
      `SELECT embedded_text_hash
       FROM discovery_search_items
       WHERE catalog_item_id = 'cat_embedding_identity'`,
    );
    const oldVector = `[1,${Array.from({ length: 1_023 }, () => "0").join(",")}]`;
    await pools.discovery.query(
      `UPDATE discovery_search_items
       SET search_embedding = $2::halfvec(1024),
           embedding_model = 'old-content-model',
           embedding_updated_at = '2026-07-23T01:31:00.000Z'
       WHERE catalog_item_id = $1`,
      ["cat_embedding_identity", oldVector],
    );

    await handlers["catalog.catalog-item.display-identity-resolved"]?.(
      displayIdentityResolvedEvent({
        catalogItemId: "cat_embedding_identity",
        title: "Revised Embedded Title",
        subtitle: null,
      }),
    );

    const revised = await pools.discovery.query<{
      embedded_text_hash: string;
      search_embedding: string | null;
      embedding_model: string | null;
      embedding_updated_at: string | null;
    }>(
      `SELECT
         embedded_text_hash,
         search_embedding::text,
         embedding_model,
         embedding_updated_at::text
       FROM discovery_search_items
       WHERE catalog_item_id = 'cat_embedding_identity'`,
    );
    expect(revised.rows[0]?.embedded_text_hash).not.toBe(original.rows[0]?.embedded_text_hash);
    expect(revised.rows[0]).toMatchObject({
      search_embedding: null,
      embedding_model: null,
      embedding_updated_at: null,
    });

    await rebuildSearchIndex();
    const rebuilt = await pools.discovery.query<{
      embedded_text_hash: string;
      search_embedding: string | null;
      embedding_model: string | null;
      embedding_updated_at: string | null;
    }>(
      `SELECT
         embedded_text_hash,
         search_embedding::text,
         embedding_model,
         embedding_updated_at::text
       FROM discovery_search_items
       WHERE catalog_item_id = 'cat_embedding_identity'`,
    );
    expect(rebuilt.rows[0]).toEqual(revised.rows[0]);
  });

  it("invalidates category facets in event order and preserves the result through rebuild", async () => {
    const handlers = buildDiscoverySearchItemProjectionHandlers(pools.discovery);
    const categoryStream = "catalog.category-cat_lifecycle";
    const itemStream = "catalog.item-cat_lifecycle_item";

    await handlers["catalog.category.created"]?.(
      projectionEvent(
        "catalog.category.created",
        { categoryId: "cat_lifecycle", name: l10n("Trading Cards") },
        categoryStream,
        1,
      ),
    );
    await handlers["catalog.category.published"]?.(
      projectionEvent("catalog.category.published", {}, categoryStream, 2),
    );
    await handlers["catalog.catalog-item.created"]?.(
      projectionEvent(
        "catalog.catalog-item.created",
        {
          itemId: "cat_lifecycle_item",
          title: l10n("Lifecycle Card"),
          subtitle: null,
          description: l10n("Category lifecycle fixture"),
        },
        itemStream,
        3,
      ),
    );
    await handlers["catalog.catalog-item.published"]?.(
      projectionEvent("catalog.catalog-item.published", { blueprintId: null }, itemStream, 4),
    );
    await handlers["catalog.catalog-item.category-assigned"]?.(
      projectionEvent("catalog.catalog-item.category-assigned", { categoryId: "cat_lifecycle" }, itemStream, 5),
    );
    expect((await loadSearchIndexRow("cat_lifecycle_item"))?.category_names).toEqual(["Trading Cards"]);

    await handlers["catalog.category.revised"]?.(
      projectionEvent("catalog.category.revised", { name: l10n("Collectible Cards") }, categoryStream, 6),
    );
    expect((await loadSearchIndexRow("cat_lifecycle_item"))?.category_names).toEqual(["Collectible Cards"]);

    await handlers["catalog.category.deprecated"]?.(
      projectionEvent("catalog.category.deprecated", {}, categoryStream, 7),
    );
    expect((await loadSearchIndexRow("cat_lifecycle_item"))?.category_names).toEqual([]);

    await handlers["catalog.category.revised"]?.(
      projectionEvent("catalog.category.revised", { name: l10n("Stale Name") }, categoryStream, 6),
    );
    const category = await pools.discovery.query<{ name: string; status: string; last_global_position: string }>(
      `SELECT name, status, last_global_position::text
       FROM discovery_search_catalog_categories
       WHERE category_id = 'cat_lifecycle'`,
    );
    expect(category.rows[0]).toEqual({
      name: "Collectible Cards",
      status: "deprecated",
      last_global_position: "7",
    });

    await handlers["catalog.category.archived"]?.(projectionEvent("catalog.category.archived", {}, categoryStream, 8));
    const incremental = await loadSearchIndexRow("cat_lifecycle_item");
    expect(incremental?.category_names).toEqual([]);
    expect(incremental?.category_slugs).toEqual([]);

    await rebuildSearchIndex();
    expect(await loadSearchIndexRow("cat_lifecycle_item")).toEqual(incremental);
  });

  it("invokes the Search Index rebuild through the existing projection operation", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
       VALUES ('cat_operation', 'Operation Card', 'active', '2026-07-23T02:00:00.000Z')`,
    );

    await rebuildContextProjectionGroup({ projectionGroups }, "discovery", "discovery-search-item-projection");

    expect(await loadSearchIndexRow("cat_operation")).toMatchObject({
      catalog_item_id: "cat_operation",
      title: "Operation Card",
    });
  });

  it("rolls back serving cutover and checkpoint resets when the production reset wrapper fails", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
       VALUES ('cat_atomic_reset', 'Before Failed Reset', 'active', '2026-07-23T02:10:00.000Z')`,
    );
    await rebuildSearchIndex();
    await pools.discovery.query(
      `UPDATE discovery_search_catalog_items
       SET title = 'Would Commit Only On Success',
           updated_at = '2026-07-23T02:11:00.000Z'
       WHERE catalog_item_id = 'cat_atomic_reset'`,
    );

    const searchGroup = projectionGroups.find(
      (group) => group.targetContextName === "discovery" && group.projectionName === "discovery-search-item-projection",
    );
    if (!searchGroup) {
      throw new Error("Discovery Search Index projection group is missing.");
    }
    for (const runner of searchGroup.subscriptionRunners) {
      await pools.discovery.query(
        `INSERT INTO event_subscription_checkpoints (
           checkpoint_key,
           projection_name,
           source_context_name,
           subscription_version,
           last_global_position,
           updated_at
         ) VALUES ($1, $2, $3, $4, 77, now())
         ON CONFLICT (checkpoint_key) DO UPDATE SET
           last_global_position = EXCLUDED.last_global_position,
           updated_at = EXCLUDED.updated_at`,
        [runner.checkpointKey, runner.projectionName, runner.sourceContextName, runner.subscriptionVersion],
      );
    }

    const before = await pools.discovery.query<{ table_oid: string; title: string }>(
      `SELECT
         'discovery_search_items'::regclass::oid::text AS table_oid,
         title
       FROM discovery_search_items
       WHERE catalog_item_id = 'cat_atomic_reset'`,
    );
    let completedRunnerResets = 0;
    let allRunnerResetsCompleted = false;
    const failingGroup = {
      ...searchGroup,
      subscriptionRunners: searchGroup.subscriptionRunners.map((runner) => ({
        ...runner,
        reset: async (...args: Parameters<typeof runner.reset>) => {
          await runner.reset(...args);
          completedRunnerResets += 1;
          allRunnerResetsCompleted = completedRunnerResets === searchGroup.subscriptionRunners.length;
        },
      })),
    };

    await expect(
      rebuildContextProjectionGroup(
        { projectionGroups: [failingGroup] },
        "discovery",
        "discovery-search-item-projection",
        {
          operationId: "op_atomic_reset_failure",
          throwIfLeaseLost: () => {
            if (allRunnerResetsCompleted) {
              throw new Error("injected outer reset failure after cutover and checkpoint resets");
            }
          },
        },
      ),
    ).rejects.toThrow("injected outer reset failure after cutover and checkpoint resets");

    const after = await pools.discovery.query<{ table_oid: string; title: string }>(
      `SELECT
         'discovery_search_items'::regclass::oid::text AS table_oid,
         title
       FROM discovery_search_items
       WHERE catalog_item_id = 'cat_atomic_reset'`,
    );
    expect(after.rows[0]).toEqual(before.rows[0]);

    const checkpoints = await pools.discovery.query<{ checkpoint_key: string; last_global_position: string }>(
      `SELECT checkpoint_key, last_global_position::text
       FROM event_subscription_checkpoints
       WHERE projection_name = 'discovery-search-item-projection'
       ORDER BY checkpoint_key`,
    );
    expect(checkpoints.rows).toEqual(
      searchGroup.subscriptionRunners.map((runner) => ({
        checkpoint_key: runner.checkpointKey,
        last_global_position: "77",
      })),
    );

    const generation = await pools.discovery.query<{
      active_generation: string;
      rebuilding_generation: string | null;
      state: string;
      operation_id: string | null;
    }>(
      `SELECT
         active_generation::text,
         rebuilding_generation::text,
         state,
         operation_id
       FROM event_projection_group_generations
       WHERE target_context_name = 'discovery'
         AND projection_name = 'discovery-search-item-projection'`,
    );
    expect(generation.rows[0]).toEqual({
      active_generation: "1",
      rebuilding_generation: null,
      state: "failed",
      operation_id: "op_atomic_reset_failure",
    });
  });

  it("required-group correction protects every production-projected printing in every provider mode", async () => {
    const fixtures = [
      ["corr_char_a", "Charizard", "Base Set 4/102 foil"],
      ["corr_char_b", "Charizard", "Base Set 4/102 nonfoil"],
      ["corr_char_wrong", "Charizard", "Base Set 6/102"],
      ["corr_pik_a", "Pikachu", "Jungle 60 foil"],
      ["corr_pik_b", "Pikachu", "Jungle 60 nonfoil"],
      ["corr_pik_wrong", "Pikachu", "Jungle 62"],
      ["corr_tsp", "TSP", "136a"],
      ["corr_luffy", "Luffy", "OP01-003"],
      ["corr_tg", "Eevee", "TG05"],
      ["corr_blastoise", "Blastoise", "Base Set"],
      ["corr_box", "Pokemon Booster Box", null],
      ["corr_native", "リザードン", null],
      ["corr_tie_a", "abcdf", null],
      ["corr_tie_b", "abcdg", null],
      ["corr_tie_c", "abcdh", null],
      ["corr_tie_d", "abcdi", null],
    ] as const;
    await pools.discovery.query(`INSERT INTO discovery_search_catalog_reference_records
      (reference_record_id, type_key, key, name, attributes) VALUES ('corr_set_tsp', 'set', 'tsp', 'TSP', '{"code":"TSP"}')`);
    await pools.discovery.query(`INSERT INTO discovery_search_catalog_fields (field_id, key, name, filterable)
      VALUES ('corr_number', 'card-number', 'Card number', true), ('corr_set', 'set', 'Set', true)`);
    for (const [id, title, subtitle] of fixtures) {
      const fields =
        id === "corr_tsp"
          ? [
              { fieldId: "corr_set", value: { referenceId: "corr_set_tsp" } },
              { fieldId: "corr_number", value: "136a" },
            ]
          : [];
      await pools.discovery.query(
        `INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, title, subtitle, status, field_values)
        VALUES ($1, $1, $2, $3, 'active', $4::jsonb)`,
        [id, title, subtitle, JSON.stringify(fields)],
      );
    }
    await rebuildSearchIndex();
    expect(await lookupServedSearchSetCodes(pools.discovery, ["tsp", "charzard", "jungel", "zard"])).toEqual(
      new Set(["tsp"]),
    );
    const vector = Array.from({ length: 1024 }, (_, index) => Number(index === 0));
    await pools.discovery.query(`UPDATE discovery_search_items SET search_embedding = $1::halfvec(1024)`, [
      `[${vector.join(",")}]`,
    ]);
    const positives = [
      ["charzard 4/102", ["corr_char_a", "corr_char_b"]],
      ["charzard 004/102", ["corr_char_a", "corr_char_b"]],
      ["pikachu jungel 60", ["corr_pik_a", "corr_pik_b"]],
      ["zard 4/102", ["corr_char_a", "corr_char_b"]],
      ["chraizard 4/102", ["corr_char_a", "corr_char_b"]],
      ["TSP 136a", ["corr_tsp"]],
      ["OP01-003", ["corr_luffy"]],
      ["TG05", ["corr_tg"]],
    ] as const;
    const negatives = [
      "charzard 5/102",
      "charzard 102/4",
      "charzard 4/102 absent",
      "TSP 136",
      "TSP 999",
      "luffy op01 002",
      "TG06",
      "999",
    ];
    for (const enabled of [false, true]) {
      const embed = vi.fn(async () => ({ vectors: [vector], totalTokens: 1 }));
      const searchSemantic = vi.fn(searchDiscoverySemanticItems);
      const dependencies = {
        db: pools.discovery,
        queryVocabulary,
        rescueEnabled: true,
        provider: enabled ? { model: "synthetic-wrong-printing", dimensions: 1024, embed } : undefined,
        cache: createQueryEmbeddingCache(),
        searchSemantic,
      };
      for (const [search, expected] of positives) {
        const page = await retrieveDiscoveryItems(dependencies, { search });
        expect(page.items.map((item) => item.catalog_item_id).sort(), search).toEqual([...expected]);
        expect(new Set(page.items.map((item) => item.catalog_item_id)).size).toBe(page.items.length);
        expect(page.nextCursor).toBeNull();
        if (/charzard|chraizard|jungel/.test(search))
          expect(page).toMatchObject({
            retrievalMode: "corrected",
            total: expected.length,
            lexicalCount: 0,
            facets: [],
            category_counts: [],
          });
      }
      for (const search of negatives)
        expect((await retrieveDiscoveryItems(dependencies, { search })).items, search).toEqual([]);
      expect(embed).not.toHaveBeenCalled();
      expect(searchSemantic).not.toHaveBeenCalled();
    }
    for (const search of ["blastois agumon", "chraizard digimon", "charzard unrelatedword"]) {
      const page = await retrieveDiscoveryItems(
        { db: pools.discovery, queryVocabulary, rescueEnabled: false },
        { search },
      );
      expect(page.items, search).toEqual([]);
      expect(page.retrievalMode).toBe("lexical");
    }
    const lexicalOnly = { db: pools.discovery, queryVocabulary, rescueEnabled: false };
    const synonymTypo = await retrieveDiscoveryItems(lexicalOnly, { search: "pkmn boostre box" });
    expect(synonymTypo.items.map((item) => item.catalog_item_id)).toEqual(["corr_box"]);
    expect(synonymTypo.retrievalMode).toBe("corrected");
    for (const search of ["abcde", "chra 4/102", "リザドン"]) {
      expect((await retrieveDiscoveryItems(lexicalOnly, { search })).items, search).toEqual([]);
    }
    expect((await lookupDiscoveryCorrectionTerms(pools.discovery, "abcde")).candidates).toEqual([
      "abcdf",
      "abcdg",
      "abcdh",
      "abcdi",
    ]);
    for (const search of ["charizard", "pkmn bb", "リザード"]) {
      expect((await retrieveDiscoveryItems(lexicalOnly, { search })).retrievalMode).toBe("lexical");
    }
    expect(
      (await retrieveDiscoveryItems({ db: pools.discovery, queryVocabulary, rescueEnabled: false }, { search: "char" }))
        .items.length,
    ).toBeGreaterThan(0);
    expect(
      (
        await retrieveDiscoveryItems(
          { db: pools.discovery, queryVocabulary, rescueEnabled: false },
          { search: "chra 4/102" },
        )
      ).items,
    ).toEqual([]);
    await variantListing("corr_listing", "10.00", [], "USD", "corr_char_a");
    await refreshAllSearchIndexMarketSignals(pools.discovery);
    const filtered = await retrieveDiscoveryItems(
      { db: pools.discovery, queryVocabulary, rescueEnabled: false },
      {
        search: "charzard 4/102",
        priceMin: "5",
        priceMax: "15",
        inStock: true,
        marketActivity: "listings",
        limit: 1,
      },
    );
    expect(filtered.items.map((item) => item.catalog_item_id)).toEqual(["corr_char_a"]);
    expect(filtered.items[0].market_summary).toMatchObject({
      lowest_price_amount: "10.00",
      active_listing_count: 1,
      total_visible_quantity: 4,
    });
    const http = await app.request("/api/marketplace/items?search=charzard%204%2F102&limit=1");
    expect(await http.json()).toMatchObject({
      retrievalMode: "corrected",
      count: 1,
      total: 1,
      lexicalCount: 0,
      nextCursor: null,
    });
  });

  it("distinct indexed correction candidates resist repeated popular terms without changing session threshold", async () => {
    await pools.discovery.query(`INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, title, status)
      SELECT 'corr_popular_' || n, 'corr-popular-' || n,
        CASE WHEN n <= 24 THEN 'Charizard' ELSE translate(md5(n::text), '0123456789', 'ghijklmnop') END,
        'active' FROM generate_series(1, 6000) AS n`);
    await pools.discovery.query(`INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, title, status)
      VALUES ('corr_other_spelling', 'corr-other-spelling', 'Charizord', 'active')`);
    await pools.discovery.query(`INSERT INTO discovery_search_catalog_fields (field_id, key, name, searchable)
      VALUES ('corr_field', 'free-text', 'Free text', true)`);
    await pools.discovery
      .query(`INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, title, description, field_values, status)
      VALUES ('corr_description', 'corr-description', 'Unrelated', 'descriptioncandidate',
        '[{"fieldId":"corr_field","value":"fieldcandidate"}]', 'active')`);
    await rebuildSearchIndex();
    await pools.discovery.query(`VACUUM (ANALYZE) discovery_search_item_identity_terms`);
    const statements: Array<{ sql: string; values: readonly unknown[] }> = [];
    const db: PgQueryable = {
      query: async <Row>(sql: string, values: readonly unknown[] = []) => {
        statements.push({ sql, values });
        return pools.discovery.query<Row>(sql, values);
      },
    };
    const before = await pools.discovery.query<{ similarity_threshold: string }>(
      `SELECT current_setting('pg_trgm.similarity_threshold') AS similarity_threshold`,
    );
    expect(before.rows[0].similarity_threshold).toBe("0.3");
    const start = performance.now();
    const cold = await lookupDiscoveryCorrectionTerms(db, "charzard");
    const coldMs = performance.now() - start;
    const warmStart = performance.now();
    expect(await lookupDiscoveryCorrectionTerms(pools.discovery, "charzard")).toEqual(cold);
    const warmMs = performance.now() - warmStart;
    expect(cold.candidates).toContain("charizard");
    expect(cold.candidates).toContain("charizord");
    expect(new Set(cold.candidates).size).toBe(cold.candidates.length);
    expect(cold.candidates.length).toBeLessThanOrEqual(20);
    expect(await lookupDiscoveryCorrectionTerms(pools.discovery, "descriptioncandidat")).toMatchObject({
      literal: false,
      prefix: false,
      candidates: [],
    });
    const plans = await pools.discovery.query<{ "QUERY PLAN": unknown }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statements[0].sql}`,
      statements[0].values,
    );
    expect(await lookupDiscoveryCorrectionTerms(pools.discovery, "fieldcandidat")).toMatchObject({
      literal: false,
      prefix: false,
      candidates: [],
    });
    const plan = JSON.stringify(plans.rows[0]["QUERY PLAN"]);
    expect(plan).toContain("Bitmap Index Scan");
    expect(plan).toContain("term %");
    const after = await pools.discovery.query(
      `SELECT current_setting('pg_trgm.similarity_threshold') AS similarity_threshold`,
    );
    expect(after.rows).toEqual(before.rows);
    console.info(
      "correction-query-plan",
      JSON.stringify({
        items: 6002,
        candidates: cold.candidates.length,
        coldMs,
        warmMs,
        plan: plans.rows[0]["QUERY PLAN"],
      }),
    );
  });

  it.each(["english", "simple"] as const)(
    "query vocabulary recovers every printing and retains literal negatives with the %s vector",
    async (config) => {
      const fixtures = [
        ["syn_print_a", "Charizard", "Base Set 4/102 foil"],
        ["syn_print_b", "Charizard", "Base Set 4/102 nonfoil"],
        ["syn_reverse", "Charizard", "Base Set 102/4"],
        ["syn_tsp", "TSP", "136a"],
        ["syn_tsp_number", "TSP", "136"],
        ["syn_etb", "Pokemon Elite Trainer Box", null],
        ["syn_incomplete", "Elite Trainer", null],
        ["syn_wrong_phrase", "Elite Box Trainer", null],
        ["syn_bb", "Pokemon Booster Box", null],
        ["syn_ygo", "Yu-Gi-Oh Booster Box", null],
        ["syn_exact", "zard", null],
      ] as const;
      for (const [id, title, subtitle] of fixtures) {
        await pools.discovery.query(
          `INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, title, subtitle, status)
         VALUES ($1, $1, $2, $3, 'active')`,
          [id, title, subtitle],
        );
      }
      await rebuildSearchIndex();
      await pools.discovery.query(
        "UPDATE discovery_search_items SET set_code = 'tsp' WHERE catalog_item_id IN ('syn_tsp', 'syn_tsp_number')",
      );
      await pools.discovery.query(
        config === "english"
          ? "UPDATE discovery_search_items SET search_text_simple = ''::tsvector"
          : "UPDATE discovery_search_items SET search_text = ''::tsvector",
      );
      await variantListing("syn_listing", "10.00", [], "USD", "syn_print_a");
      const search = (query: string) =>
        searchDiscoveryItems(
          pools.discovery,
          { search: query, includeTotal: true },
          { queryVocabulary, loadFacets: false },
        );
      const ids = async (query: string) => (await search(query)).items.map((item) => item.catalog_item_id).sort();
      expect(await ids("zard 4/102")).toEqual(["syn_print_a", "syn_print_b"]);
      expect(await ids("zard 102/4")).toEqual(["syn_reverse"]);
      expect(await ids("zard 4/999")).toEqual([]);
      expect(await ids("zard 004/102")).toEqual(["syn_print_a", "syn_print_b"]);
      expect(await ids("zard 4/102 absent")).toEqual([]);
      expect(await ids("zard!4/102")).toEqual([]);
      expect(await ids("TSP 136a")).toEqual(["syn_tsp"]);
      expect(await ids("TSP 136")).toEqual(["syn_tsp_number"]);
      expect(await ids("TSP 999")).toEqual([]);
      expect(await ids("ETB")).toEqual(["syn_etb"]);
      expect(await ids("pkmn ETB")).toEqual(["syn_etb"]);
      expect(await ids("pkmn pkmn ETB")).toEqual(["syn_etb"]);
      expect(await ids("elite trainer box")).toEqual(["syn_etb", "syn_wrong_phrase"]);
      expect(await ids("pkmn BB")).toEqual(["syn_bb"]);
      expect(await ids("pkmn/BB")).toEqual(["syn_bb"]);
      expect(await ids("ygo BB")).toEqual(["syn_ygo"]);
      expect((await search("zard")).items[0]?.catalog_item_id).toBe("syn_exact");
      const expanded = await search("zard 4/102");
      const original = await search("charizard 4/102");
      expect(
        expanded.items.map((item) => [item.catalog_item_id, item.title, item.subtitle, item.market_summary]),
      ).toEqual(original.items.map((item) => [item.catalog_item_id, item.title, item.subtitle, item.market_summary]));
      expect(expanded.items.find((item) => item.catalog_item_id === "syn_print_a")?.market_summary).toMatchObject({
        lowest_price_amount: "10.00",
      });
      const classified = await classifyProtectedSearchTokens("TSP 136a charzard 4/102 jungel 60 zard 4/102", (codes) =>
        lookupServedSearchSetCodes(pools.discovery, codes),
      );
      expect(classified.filter((token) => token.protected).map((token) => token.raw)).toEqual([
        "TSP",
        "136a",
        "4/102",
        "60",
        "4/102",
      ]);
    },
  );

  it("suggestion vocabulary uses whole phrases, every final prefix alternative, diacritics and CJK", async () => {
    for (const [id, title] of [
      ["suggest_etb", "Pokémon Elite Trainer Box リザードン"],
      ["suggest_bb", "Pokemon Booster Boxes"],
      ["suggest_zard", "Charizard"],
      ["suggest_literal", "zardex"],
      ["suggest_wrong", "Pokemon Elite Box Trainer"],
    ]) {
      await pools.discovery.query(
        `INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, title, status) VALUES ($1, $1, $2, 'active')`,
        [id, title],
      );
    }
    await rebuildSearchIndex();
    const ids = async (query: string) =>
      (await suggestDiscoveryItems(pools.discovery, query, queryVocabulary)).map((item) => item.catalogItemId).sort();
    expect(await ids("pkmn ETB")).toEqual(["suggest_etb"]);
    expect(await ids("ETB リザード")).toEqual(["suggest_etb"]);
    expect(await ids("Pokémon ETB")).toEqual(["suggest_etb"]);
    expect(await ids("Pokémon ETB リザード".normalize("NFD"))).toEqual(["suggest_etb"]);
    expect(await ids("pkmn BB")).toEqual(["suggest_bb"]);
    expect(await ids("zard")).toEqual(["suggest_literal", "suggest_zard"]);
    expect(await ids("pkmn ETB missing")).toEqual([]);
    expect(
      (
        await searchDiscoveryItems(
          pools.discovery,
          { search: "pkmn ETB リザード" },
          { queryVocabulary, loadFacets: false },
        )
      ).items.map((item) => item.catalog_item_id),
    ).toEqual(["suggest_etb"]);
    // Isolate each config so one successful OR branch cannot mask a broken other branch.
    const snapshot = await pools.discovery.query<{
      catalog_item_id: string;
      search_text: string;
      search_text_simple: string;
    }>("SELECT catalog_item_id, search_text::text, search_text_simple::text FROM discovery_search_items");
    await pools.discovery.query("UPDATE discovery_search_items SET search_text_simple = ''::tsvector");
    expect(await ids("pkmn BB")).toEqual(["suggest_bb"]);
    for (const row of snapshot.rows)
      await pools.discovery.query(
        "UPDATE discovery_search_items SET search_text = ''::tsvector, search_text_simple = $2::tsvector WHERE catalog_item_id = $1",
        [row.catalog_item_id, row.search_text_simple],
      );
    expect(await ids("pkmn BB")).toEqual(["suggest_bb"]);
  });

  it("matches Latin diacritics symmetrically for titles and aliases", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (
         catalog_item_id, title, status, resolved_aliases, updated_at
       ) VALUES
         ('cat_plain_pokemon', 'Pokemon Anniversary', 'active', '{}'::jsonb, now()),
         ('cat_accented_pokemon', 'Pokémon Celebration', 'active', '{}'::jsonb, now()),
         (
           'cat_alias_pokemon',
           'Pocket Monsters',
           'active',
           '{"en":[{"aliasHash":"alias-pokemon","aliasText":"Pokémon Legacy","normalizedAliasText":"pokémon legacy","aliasType":"official-equivalent","confidence":"high","broad":false}]}'::jsonb,
           now()
         )`,
    );
    await rebuildSearchIndex();

    const searchItemIds = async (query: string) => {
      const response = await app.request(`/api/marketplace/items?search=${encodeURIComponent(query)}`);
      expect(response.status).toBe(200);
      const body = await response.json();
      return body.items.map((item: { catalog_item_id: string }) => item.catalog_item_id);
    };

    expect(await searchItemIds("Pokémon Anniversary")).toContain("cat_plain_pokemon");
    expect(await searchItemIds("Pokemon Celebration")).toContain("cat_accented_pokemon");
    expect(await searchItemIds("Pokemon Legacy")).toContain("cat_alias_pokemon");
  });

  it.each(["legacy", "modern", "operator"])(
    "operator removal matches automatic visibility / legacy-modern parity: %s",
    async (shape) => {
      const handlers = buildDiscoveryMarketProjectionHandlers(pools.discovery);
      const at = "2026-07-23T03:00:10.000Z";
      const project = async (type: string, data: Record<string, unknown>, streamId: string, position: number) => {
        expect(handlers[type]).toBeTypeOf("function");
        await handlers[type]!(projectionEvent(type, data, streamId, position));
      };
      await pools.discovery.query(
        `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status) VALUES ('cat_removal', 'Removal Item', 'active')`,
      );
      await rebuildSearchIndex();
      const owner = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      for (const [listingId, accountId, price, position] of [
        ["lst_1", owner, "10.00", 1],
        ["lst_2", "acc_2", "20.00", 4],
      ] as const) {
        await project(
          "identity.account.created",
          { accountId, displayName: accountId },
          `identity.account-${accountId}`,
          position,
        );
        await project(
          "marketplace.listing.created",
          {
            listingId,
            accountId,
            inventoryItemId: `inv_${listingId}`,
            catalogItemId: "cat_removal",
            productId: "prd_removal",
            itemTitle: "Removal Item",
            selectedOptions: [],
            productMeasureSnapshot: { quantity: 1, unit: "item" },
            priceAmount: price,
            priceCurrencyCode: "USD",
            quantityCap: 1,
          },
          `marketplace.listing-${listingId}`,
          position + 1,
        );
        await project("marketplace.listing.published", {}, `marketplace.listing-${listingId}`, position + 2);
      }
      const listings = async () =>
        (
          await pools.discovery.query(
            `SELECT listing_id, account_id, status, price_amount::text FROM discovery_market_listings ORDER BY listing_id`,
          )
        ).rows;
      const signals = async () =>
        (
          await pools.discovery.query(
            `SELECT lowest_price_amount::text, visible_quantity FROM discovery_search_items WHERE catalog_item_id = 'cat_removal'`,
          )
        ).rows;
      expect(await signals()).toEqual([{ lowest_price_amount: "10.00", visible_quantity: 2 }]);
      const reportId = "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const listingEnforcement = {
        version: 1,
        listingEnforcementActionId: "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        accountId: "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        source: shape === "operator" ? "operator-unlist" : "automatic-report-threshold",
        sourceActionId: shape === "operator" ? "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV" : reportId,
        occurredAt: at,
      };
      const type = `marketplace.listing.${shape === "operator" ? "operator" : "auto"}-unlisted`;
      await project(
        type,
        shape === "operator"
          ? { listingEnforcement }
          : {
              reportId,
              reportCount: 3,
              threshold: 3,
              autoUnlistedAt: at,
              ...(shape === "modern" ? { listingEnforcement } : {}),
            },
        "marketplace.listing-lst_1",
        10,
      );
      // Independent public-output contract from immutable base 43d1c261; the second owner remains visible.
      expect(await listings()).toEqual([
        { listing_id: "lst_1", account_id: owner, status: "paused", price_amount: "10.00" },
        { listing_id: "lst_2", account_id: "acc_2", status: "active", price_amount: "20.00" },
      ]);
      expect(await signals()).toEqual([{ lowest_price_amount: "20.00", visible_quantity: 1 }]);
      const feed = (
        await pools.discovery.query(
          "SELECT eligibility_status, exclusion_reasons FROM discovery_google_shopping_feed_rows WHERE listing_id = 'lst_1'",
        )
      ).rows[0]!;
      expect(feed.eligibility_status).toBe("excluded");
      expect(feed.exclusion_reasons).toContain("listing-not-active");
      await project(
        type,
        shape === "operator" ? { listingEnforcement } : { reportId, reportCount: 3, threshold: 3, autoUnlistedAt: at },
        "marketplace.listing-lst_1",
        9,
      );
      expect(await signals()).toEqual([{ lowest_price_amount: "20.00", visible_quantity: 1 }]);
      const columns = (
        await pools.discovery.query(`SELECT * FROM discovery_market_listings WHERE listing_id = 'lst_1'`)
      ).rows[0]!;
      expect(Object.keys(columns).some((key) => key.includes("enforcement"))).toBe(false);
    },
  );

  it("keeps market signals current through listing lifecycle and an absent-aggregate shadow cutover", async () => {
    const handlers = buildDiscoveryMarketProjectionHandlers(pools.discovery);
    let eventPosition = 1;
    const project = async (type: string, streamId: string, streamVersion: number, data: Record<string, unknown>) => {
      const handler = handlers[type];
      expect(handler).toBeDefined();
      await handler?.(
        buildTransportEvent(type, data, {
          id: `evt_market_signal_${eventPosition}`,
          streamId,
          streamVersion,
          globalPosition: String(eventPosition++),
          tenantId: "tnt_test",
          audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
          timing: {
            occurredAt: `2026-07-14T00:00:${String(eventPosition).padStart(2, "0")}.000Z`,
            recordedAt: `2026-07-14T00:00:${String(eventPosition).padStart(2, "0")}.000Z`,
          },
        }),
      );
    };
    const signals = async () => {
      const result = await pools.discovery.query<{
        lowest_price_amount: string | null;
        visible_quantity: number | null;
      }>(
        `SELECT lowest_price_amount::text AS lowest_price_amount, visible_quantity
         FROM discovery_search_items
         WHERE catalog_item_id = 'cat_market_signal'`,
      );
      return result.rows[0];
    };

    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status)
       VALUES ('cat_market_signal', 'Market Signal Item', 'active')`,
    );
    await rebuildSearchIndex();
    await project("identity.account.created", "identity.account-acc_market_signal", 1, {
      accountId: "acc_market_signal",
      displayName: "Market Signal Account",
    });
    await project("inventory.item.created", "inventory.item-inv_market_signal_1", 1, {
      itemId: "inv_market_signal_1",
      accountId: "acc_market_signal",
      catalogItemId: "cat_market_signal",
      productId: "prd_market_signal_1",
      selectedOptions: [],
      storageLocationId: "loc_market_signal",
      totalQuantity: 5,
    });
    await project("marketplace.listing.created", "marketplace.listing-lst_market_signal_1", 1, {
      listingId: "lst_market_signal_1",
      accountId: "acc_market_signal",
      inventoryItemId: "inv_market_signal_1",
      catalogItemId: "cat_market_signal",
      productId: "prd_market_signal_1",
      itemTitle: "Market Signal Item",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      productMeasureSnapshot: { quantity: 1, unit: "item" },
      storageLocationName: "Test location",
      shipFromCode: "US-IL",
      priceAmount: "10.00",
      priceCurrencyCode: "USD",
      quantityCap: 4,
    });
    expect(await signals()).toEqual({ lowest_price_amount: null, visible_quantity: null });

    await project("marketplace.listing.published", "marketplace.listing-lst_market_signal_1", 2, {});
    expect(await signals()).toEqual({ lowest_price_amount: "10.00", visible_quantity: 4 });

    await project("marketplace.listing.price-updated", "marketplace.listing-lst_market_signal_1", 3, {
      priceAmount: "12.00",
      priceCurrencyCode: "USD",
    });
    expect(await signals()).toEqual({ lowest_price_amount: "12.00", visible_quantity: 4 });

    await project("inventory.hold.placed", "inventory.hold-hld_market_signal", 1, {
      holdId: "hld_market_signal",
      itemId: "inv_market_signal_1",
      quantity: 4,
    });
    expect(await signals()).toEqual({ lowest_price_amount: "12.00", visible_quantity: 1 });

    await project("marketplace.listing.quantity-cap-updated", "marketplace.listing-lst_market_signal_1", 4, {
      quantityCap: 0,
    });
    expect(await signals()).toEqual({ lowest_price_amount: null, visible_quantity: null });

    await project("marketplace.listing.quantity-cap-updated", "marketplace.listing-lst_market_signal_1", 5, {
      quantityCap: 4,
    });
    await project("inventory.hold.released", "inventory.hold-hld_market_signal", 2, {
      holdId: "hld_market_signal",
      releasedAt: "2026-07-14T00:01:00.000Z",
    });
    expect(await signals()).toEqual({ lowest_price_amount: "12.00", visible_quantity: 4 });

    await project("inventory.item.created", "inventory.item-inv_market_signal_2", 1, {
      itemId: "inv_market_signal_2",
      accountId: "acc_market_signal",
      catalogItemId: "cat_market_signal",
      productId: "prd_market_signal_2",
      selectedOptions: [],
      storageLocationId: "loc_market_signal",
      totalQuantity: 2,
    });
    await project("marketplace.listing.created", "marketplace.listing-lst_market_signal_2", 1, {
      listingId: "lst_market_signal_2",
      accountId: "acc_market_signal",
      inventoryItemId: "inv_market_signal_2",
      catalogItemId: "cat_market_signal",
      productId: "prd_market_signal_2",
      itemTitle: "Market Signal Item",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      productMeasureSnapshot: { quantity: 1, unit: "item" },
      storageLocationName: "Test location",
      shipFromCode: "US-IL",
      priceAmount: "20.00",
      priceCurrencyCode: "USD",
      quantityCap: 2,
    });
    await project("marketplace.listing.published", "marketplace.listing-lst_market_signal_2", 2, {});
    expect(await signals()).toEqual({ lowest_price_amount: "12.00", visible_quantity: 6 });

    await project("inventory.item.created", "inventory.item-inv_market_signal_legacy", 1, {
      itemId: "inv_market_signal_legacy",
      accountId: "acc_market_signal",
      catalogItemId: "cat_market_signal",
      productId: "prd_market_signal_legacy",
      selectedOptions: [],
      storageLocationId: "loc_market_signal",
      totalQuantity: 7,
    });
    await project("marketplace.listing.created", "marketplace.listing-lst_market_signal_legacy", 1, {
      listingId: "lst_market_signal_legacy",
      accountId: "acc_market_signal",
      inventoryItemId: "inv_market_signal_legacy",
      catalogItemId: "cat_market_signal",
      productId: "prd_market_signal_legacy",
      itemTitle: "Legacy amount-only Market Signal Item",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      productMeasureSnapshot: { quantity: 1, unit: "item" },
      storageLocationName: "Test location",
      shipFromCode: "US-IL",
      priceAmount: "1.00",
      quantityCap: 7,
    });
    await project("marketplace.listing.published", "marketplace.listing-lst_market_signal_legacy", 2, {});
    expect(await signals()).toEqual({ lowest_price_amount: "12.00", visible_quantity: 6 });

    await project(
      "marketplace.seller-listing-availability.disabled",
      "marketplace.seller-listing-availability-acc_market_signal",
      1,
      {
        accountId: "acc_market_signal",
        reasonCategory: "away",
        availableAgainOn: null,
      },
    );
    expect(await signals()).toEqual({ lowest_price_amount: null, visible_quantity: null });
    await project(
      "marketplace.seller-listing-availability.enabled",
      "marketplace.seller-listing-availability-acc_market_signal",
      2,
      { accountId: "acc_market_signal" },
    );
    expect(await signals()).toEqual({ lowest_price_amount: "12.00", visible_quantity: 6 });

    await project("marketplace.listing.paused", "marketplace.listing-lst_market_signal_1", 6, {});
    expect(await signals()).toEqual({ lowest_price_amount: "20.00", visible_quantity: 2 });
    await project("marketplace.listing.withdrawn", "marketplace.listing-lst_market_signal_2", 3, {});
    expect(await signals()).toEqual({ lowest_price_amount: null, visible_quantity: null });

    await project("marketplace.listing.published", "marketplace.listing-lst_market_signal_2", 4, {});
    expect(await signals()).toEqual({ lowest_price_amount: "20.00", visible_quantity: 2 });
    await rebuildSearchIndex({
      onShadowReady: async (db) => {
        const shadow = await db.query<{ lowest_price_amount: string | null; visible_quantity: number | null }>(
          `SELECT lowest_price_amount::text AS lowest_price_amount, visible_quantity
           FROM discovery_search_items_rebuild
           WHERE catalog_item_id = 'cat_market_signal'`,
        );
        expect(shadow.rows[0]).toEqual({ lowest_price_amount: "20.00", visible_quantity: 2 });

        await project("marketplace.listing.withdrawn", "marketplace.listing-lst_market_signal_2", 5, {});
        expect(await signals()).toEqual({ lowest_price_amount: null, visible_quantity: null });
      },
    });
    expect(await signals()).toEqual({ lowest_price_amount: null, visible_quantity: null });
  });

  it("keyset-paginates both price sorts without duplicates or gaps and keeps zero-listing items last", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_items (
         catalog_item_id,
         title,
         status,
         lowest_price_amount,
         visible_quantity
       ) VALUES
         ('cat_price_a', 'A', 'active', 10.00, 1),
         ('cat_price_b', 'B', 'active', 10.00, 2),
         ('cat_price_c', 'C', 'active', 20.00, 3),
         ('cat_price_d', 'D', 'active', NULL, NULL),
         ('cat_price_e', 'E', 'active', NULL, NULL)`,
    );

    const readAllPages = async (sort: "price_asc" | "price_desc") => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ sort, limit: "2" });
        if (cursor) query.set("cursor", cursor);
        const response = await app.request(`/api/marketplace/items?${query.toString()}`);
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          items: Array<{ catalog_item_id: string }>;
          nextCursor: string | null;
        };
        ids.push(...body.items.map((item) => item.catalog_item_id));
        cursor = body.nextCursor;
      } while (cursor);
      return ids;
    };

    expect(await readAllPages("price_asc")).toEqual([
      "cat_price_a",
      "cat_price_b",
      "cat_price_c",
      "cat_price_d",
      "cat_price_e",
    ]);
    expect(await readAllPages("price_desc")).toEqual([
      "cat_price_c",
      "cat_price_b",
      "cat_price_a",
      "cat_price_e",
      "cat_price_d",
    ]);
  });

  it("combines price and in-stock filters with facet counts", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_items (
         catalog_item_id,
         title,
         status,
         field_filter_values,
         lowest_price_amount,
         visible_quantity
       ) VALUES
         ('cat_budget_rare', 'Budget Rare', 'active', '[{"fieldId":"rarity","label":"Rarity","value":"rare","valueLabel":"Rare"}]'::jsonb, 15.00, 1),
         ('cat_expensive_rare', 'Expensive Rare', 'active', '[{"fieldId":"rarity","label":"Rarity","value":"rare","valueLabel":"Rare"}]'::jsonb, 40.00, 1),
         ('cat_budget_common', 'Budget Common', 'active', '[{"fieldId":"rarity","label":"Rarity","value":"common","valueLabel":"Common"}]'::jsonb, 20.00, 0),
         ('cat_unlisted_rare', 'Unlisted Rare', 'active', '[{"fieldId":"rarity","label":"Rarity","value":"rare","valueLabel":"Rare"}]'::jsonb, NULL, NULL)`,
    );

    const response = await app.request("/api/marketplace/items?priceMin=10&priceMax=25&inStock=true&includeTotal=true");
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      total: number;
      items: Array<{ catalog_item_id: string }>;
      facets: Array<{ id: string; values: Array<{ id: string; count: number }> }>;
    };
    expect(body.total).toBe(1);
    expect(body.items.map((item) => item.catalog_item_id)).toEqual(["cat_budget_rare"]);
    expect(body.facets.find((facet) => facet.id === "rarity")?.values).toEqual([
      expect.objectContaining({ id: "rare", count: 1 }),
    ]);
  });

  it("does not expose draft catalog items through public status params or bulk preview", async () => {
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
       VALUES
         ('cat_public_active', 'Public Active Item', 'active', now()),
         ('cat_private_draft', 'Draft Leak Item', 'draft', now())`,
    );

    await rebuildSearchIndex();

    const searchResponse = await app.request("/api/marketplace/items?status=draft&includeTotal=true");
    expect(searchResponse.status).toBe(200);
    const searchBody = await searchResponse.json();
    expect(searchBody.total).toBe(1);
    expect(searchBody.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      "cat_public_active",
    ]);
    expect(searchBody.items.every((item: { status: string }) => item.status === "active")).toBe(true);

    const archivedSearchResponse = await app.request("/api/marketplace/items?status=archived&includeTotal=true");
    expect(archivedSearchResponse.status).toBe(200);
    const archivedSearchBody = await archivedSearchResponse.json();
    expect(archivedSearchBody.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      "cat_public_active",
    ]);

    const bulkResponse = await app.request("/api/marketplace/items/bulk-cart-preview?status=draft&includeTotal=true");
    expect(bulkResponse.status).toBe(200);
    const bulkBody = await bulkResponse.json();
    expect(bulkBody.lines.map((line: { catalog_item_id: string }) => line.catalog_item_id)).toEqual([
      "cat_public_active",
    ]);
  });

  it("does not match active containers by draft contained item text until the contained item is published", async () => {
    const handlers = buildDiscoverySearchItemProjectionHandlers(pools.discovery);
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, language_code, title, status, updated_at)
       VALUES
         ('cat_public_container', 'en', 'Public Booster Box', 'active', now()),
         ('cat_secret_contained', 'ja', 'Secret Contained Leak', 'draft', now())`,
    );
    await rebuildSearchIndex();

    await handlers["catalog.product-contents.resolved"]?.(
      productContentsResolvedEvent({
        containerCatalogItemId: "cat_public_container",
        containedCatalogItemId: "cat_secret_contained",
      }),
    );

    const draftSearchResponse = await app.request(
      `/api/marketplace/items?language=en&search=${encodeURIComponent("Secret Contained Leak")}&includeTotal=true`,
    );
    expect(draftSearchResponse.status).toBe(200);
    const draftSearchBody = await draftSearchResponse.json();
    expect(draftSearchBody.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).not.toContain(
      "cat_public_container",
    );
    expect(draftSearchBody.total).toBe(0);

    await handlers["catalog.catalog-item.published"]?.(catalogItemPublishedEvent("cat_secret_contained"));

    const publishedSearchResponse = await app.request(
      `/api/marketplace/items?language=en&search=${encodeURIComponent("Secret Contained Leak")}&includeTotal=true`,
    );
    expect(publishedSearchResponse.status).toBe(200);
    const publishedSearchBody = await publishedSearchResponse.json();
    expect(publishedSearchBody.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
      "cat_public_container",
    ]);
  });

  it("matches an active container only by its contents and re-folds the tsvector when the contained item text changes", async () => {
    const handlers = buildDiscoverySearchItemProjectionHandlers(pools.discovery);
    await pools.discovery.query(
      `INSERT INTO discovery_search_catalog_items (catalog_item_id, language_code, title, status, updated_at)
       VALUES
         ('cat_fold_container', 'en', 'Grandmaster Collector Tin', 'active', now()),
         ('cat_fold_contained', 'en', 'Zephyrquux Alpha Card', 'active', now())`,
    );
    await rebuildSearchIndex();

    await handlers["catalog.product-contents.resolved"]?.(
      productContentsResolvedEvent({
        containerCatalogItemId: "cat_fold_container",
        containedCatalogItemId: "cat_fold_contained",
      }),
    );

    // The container is found by a term that appears ONLY in its contained item's
    // title, resolved purely through the folded item tsvector (no correlated EXISTS).
    // The contained item also matches the term via its own title (weight A) and,
    // because contents fold in at weight D, it correctly ranks ahead of the
    // content-only container match — preserving exact-item-before-content ordering.
    const containedTermBody = await (
      await app.request(
        `/api/marketplace/items?language=en&search=${encodeURIComponent("Zephyrquux")}&includeTotal=true`,
      )
    ).json();
    const containedTermIds = containedTermBody.items.map((item: { catalog_item_id: string }) => item.catalog_item_id);
    expect(containedTermIds).toContain("cat_fold_container");
    expect(containedTermIds).toContain("cat_fold_contained");
    expect(containedTermIds.indexOf("cat_fold_contained")).toBeLessThan(containedTermIds.indexOf("cat_fold_container"));
    expect(containedTermBody.total).toBe(2);

    // A contents change (the contained item's display identity is revised) re-folds
    // the container's tsvector against the new text.
    await handlers["catalog.catalog-item.display-identity-resolved"]?.(
      displayIdentityResolvedEvent({
        catalogItemId: "cat_fold_contained",
        title: "Wobblenaut Omega Card",
        subtitle: null,
      }),
    );

    const newTermIds = (
      await (
        await app.request(
          `/api/marketplace/items?language=en&search=${encodeURIComponent("Wobblenaut")}&includeTotal=true`,
        )
      ).json()
    ).items.map((item: { catalog_item_id: string }) => item.catalog_item_id);
    expect(newTermIds).toContain("cat_fold_container");
    expect(newTermIds).toContain("cat_fold_contained");

    // The stale contained term no longer matches the container (re-folded) nor the
    // contained item itself (renamed) after the contents change.
    const staleTermBody = await (
      await app.request(
        `/api/marketplace/items?language=en&search=${encodeURIComponent("Zephyrquux")}&includeTotal=true`,
      )
    ).json();
    expect(staleTermBody.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).not.toContain(
      "cat_fold_container",
    );
    expect(staleTermBody.total).toBe(0);
  });

  describe("Catalog alias facts in search (#1911)", () => {
    const aliasSeed = {
      categoryId: "cat_pokemon",
      blueprintId: "bpr_card",
      fieldId: "fld_name",
      englishItemId: "cat_cacnea_en",
      japaneseItemId: "cat_cacnea_ja",
    };

    async function seedAliasFixture() {
      await sendCommand(catalogServices.categories.commandHandler, `catalog.category-${aliasSeed.categoryId}`, {
        type: "CreateCategory",
        categoryId: aliasSeed.categoryId as never,
        key: "pokemon",
        name: l10n("Pokemon"),
        description: l10n("Pokemon cards"),
        displayOrder: 0,
      });
      await sendCommand(catalogServices.categories.commandHandler, `catalog.category-${aliasSeed.categoryId}`, {
        type: "PublishCategory",
      });
      await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${aliasSeed.fieldId}`, {
        type: "CreateField",
        fieldId: aliasSeed.fieldId as never,
        key: "card-name",
        name: l10n("Card Name"),
        description: l10n("The printed card name"),
        valueType: "string",
        behavior: { filterable: true, searchable: true, sortable: true },
      });
      await sendCommand(catalogServices.fields.commandHandler, `catalog.field-${aliasSeed.fieldId}`, {
        type: "ActivateField",
      });
      await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${aliasSeed.blueprintId}`, {
        type: "CreateBlueprint",
        blueprintId: aliasSeed.blueprintId as never,
        key: "card",
        name: l10n("Pokemon Card"),
        description: l10n("A tradable card"),
      });
      await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${aliasSeed.blueprintId}`, {
        type: "SetBlueprintFields",
        fieldRules: [{ fieldId: aliasSeed.fieldId as never, required: true }],
      });
      await sendCommand(catalogServices.blueprints.commandHandler, `catalog.blueprint-${aliasSeed.blueprintId}`, {
        type: "PublishBlueprint",
      });

      for (const item of [
        { id: aliasSeed.englishItemId, lang: "en", title: l10n("Cacnea"), name: "Cacnea" },
        { id: aliasSeed.japaneseItemId, lang: "ja", title: l10n("サボネア"), name: "サボネア" },
      ]) {
        await sendCommand(catalogServices.items.commandHandler, `catalog.item-${item.id}`, {
          type: "CreateCatalogItem",
          itemId: item.id as never,
          languageCode: item.lang,
          title: item.title,
          subtitle: l10n("Base"),
          description: l10n("A cactus Pokemon card"),
        });
        await sendCommand(catalogServices.items.commandHandler, `catalog.item-${item.id}`, {
          type: "AssignBlueprintToCatalogItem",
          blueprintId: aliasSeed.blueprintId as never,
        });
        await sendCommand(catalogServices.items.commandHandler, `catalog.item-${item.id}`, {
          type: "SetCatalogItemFieldValue",
          fieldId: aliasSeed.fieldId as never,
          value: item.name,
        });
        await sendCommand(catalogServices.items.commandHandler, `catalog.item-${item.id}`, {
          type: "AssignCatalogItemToCategory",
          categoryId: aliasSeed.categoryId as never,
        });
        await drainContextProcesses({ subscriptionRunners });
        await sendCommand(catalogServices.items.commandHandler, `catalog.item-${item.id}`, {
          type: "PublishCatalogItem",
        });
      }
    }

    async function recordJapaneseItemAliases(
      aliases: ReadonlyArray<Record<string, unknown>>,
      resolvedAliasHash: string,
    ) {
      await sendCommand(catalogServices.items.commandHandler, `catalog.item-${aliasSeed.japaneseItemId}`, {
        type: "RecordCatalogItemAliases",
        catalogItemId: aliasSeed.japaneseItemId as never,
        aliasLanguageCode: "en",
        aliases: aliases as never,
        resolvedAliasHash,
        resolverVersion: 1,
        resolvedAt: "2026-06-16T00:00:00.000Z",
      });
    }

    async function searchItemIds(query: string): Promise<string[]> {
      const response = await app.request(
        `/api/marketplace/items?search=${encodeURIComponent(query)}&includeTotal=true`,
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      return body.items.map((item: { catalog_item_id: string }) => item.catalog_item_id);
    }

    it("finds a Japanese card by its accepted English official-equivalent alias", async () => {
      await seedAliasFixture();
      await drainContextProcesses({ subscriptionRunners });

      // Before the alias fact, an English query never reaches the Japanese card.
      expect(await searchItemIds("Cacnea")).toEqual([aliasSeed.englishItemId]);

      await recordJapaneseItemAliases(
        [
          {
            aliasHash: "alias-cacnea-en",
            aliasText: "Cacnea",
            normalizedAliasText: "cacnea",
            aliasType: "official-equivalent",
            confidence: "high",
            broad: false,
            providerKey: "tcgdex",
            sourceCategory: "provider-same-id-localized-endpoint",
          },
        ],
        "resolved-cacnea-1",
      );
      await drainContextProcesses({ subscriptionRunners });

      const ids = await searchItemIds("Cacnea");
      expect(ids).toContain(aliasSeed.englishItemId);
      expect(ids).toContain(aliasSeed.japaneseItemId);
    });

    it("finds a public Japanese card by both names once its title shows them, and keeps its old address", async () => {
      await seedAliasFixture();
      await drainContextProcesses({ subscriptionRunners });
      const itemRow = async () =>
        (
          await pools.discovery.query<{ slug: string; title: string; language_code: string }>(
            "SELECT slug, title, language_code FROM discovery_search_catalog_items WHERE catalog_item_id = $1",
            [aliasSeed.japaneseItemId],
          )
        ).rows[0]!;
      const before = await itemRow();

      await sendCommand(catalogServices.items.commandHandler, `catalog.item-${aliasSeed.japaneseItemId}`, {
        type: "RecordCatalogItemDisplayIdentity",
        catalogItemId: aliasSeed.japaneseItemId as never,
        languageCode: "ja",
        title: "Cacnea (サボネア)",
        subtitle: "Base",
        displayTemplateKey: null,
        displayTemplateTargetKind: null,
        displayTemplateTargetId: null,
        displayIdentityHash: "synthetic-cacnea",
        resolverVersion: 3,
        resolvedAt: "2026-12-31T00:00:00.000Z",
        resolutionStatus: "degraded",
        missingTokens: [],
      });
      await drainContextProcesses({ subscriptionRunners });

      const both = [aliasSeed.englishItemId, aliasSeed.japaneseItemId].sort();
      expect((await searchItemIds("Cacnea")).sort()).toEqual(both);
      expect(await searchItemIds("サボネア")).toEqual([aliasSeed.japaneseItemId]);
      const after = await itemRow();
      expect(after).toMatchObject({ title: "Cacnea (サボネア)", language_code: "ja" });
      const redirect = await pools.discovery.query(
        "SELECT entity_id, target_slug FROM discovery_slug_redirects WHERE entity_kind = 'item' AND slug = $1",
        [before.slug],
      );
      expect(redirect.rows).toEqual([{ entity_id: aliasSeed.japaneseItemId, target_slug: after.slug }]);
    });

    it("keeps native Japanese kana queries searchable, including substrings", async () => {
      await seedAliasFixture();
      await drainContextProcesses({ subscriptionRunners });

      // Whole-run native query.
      expect(await searchItemIds("サボネア")).toEqual([aliasSeed.japaneseItemId]);
      // Substring native query works under the CJK n-gram tokenization.
      expect(await searchItemIds("サボネ")).toEqual([aliasSeed.japaneseItemId]);
    });

    it("ranks an exact English title above a broad species alias match", async () => {
      await seedAliasFixture();
      // The English Cacnea also carries a broad species alias for "Cacnea" so a
      // species match competes with the exact-title English item.
      await sendCommand(catalogServices.items.commandHandler, `catalog.item-${aliasSeed.englishItemId}`, {
        type: "RecordCatalogItemAliases",
        catalogItemId: aliasSeed.englishItemId as never,
        aliasLanguageCode: "en",
        aliases: [] as never,
        resolvedAliasHash: "resolved-en-empty",
        resolverVersion: 1,
        resolvedAt: "2026-06-16T00:00:00.000Z",
      });
      // Japanese card only matches "Cacnea" through a broad species alias.
      await recordJapaneseItemAliases(
        [
          {
            aliasHash: "alias-cacnea-species",
            aliasText: "Cacnea",
            normalizedAliasText: "cacnea",
            aliasType: "species-name",
            confidence: "high",
            broad: true,
            providerKey: "tcgdex",
            sourceCategory: "provider-species-name",
          },
        ],
        "resolved-cacnea-species",
      );
      await drainContextProcesses({ subscriptionRunners });

      const ids = await searchItemIds("Cacnea");
      // Exact English title outranks the broad species alias on the Japanese card.
      expect(ids[0]).toBe(aliasSeed.englishItemId);
      expect(ids).toContain(aliasSeed.japaneseItemId);
    });

    it("does not let a generated low-confidence alias outrank an official English title", async () => {
      await seedAliasFixture();
      // A second English item whose only "Cacnea" tie is a generated translation.
      await sendCommand(catalogServices.items.commandHandler, `catalog.item-cat_generated`, {
        type: "CreateCatalogItem",
        itemId: "cat_generated" as never,
        languageCode: "en",
        title: l10n("Spiky Cactus"),
        subtitle: l10n("Base"),
        description: l10n("Generated translation candidate"),
      });
      await sendCommand(catalogServices.items.commandHandler, `catalog.item-cat_generated`, {
        type: "AssignBlueprintToCatalogItem",
        blueprintId: aliasSeed.blueprintId as never,
      });
      await sendCommand(catalogServices.items.commandHandler, `catalog.item-cat_generated`, {
        type: "SetCatalogItemFieldValue",
        fieldId: aliasSeed.fieldId as never,
        value: "Spiky Cactus",
      });
      await drainContextProcesses({ subscriptionRunners });
      await sendCommand(catalogServices.items.commandHandler, `catalog.item-cat_generated`, {
        type: "PublishCatalogItem",
      });
      await sendCommand(catalogServices.items.commandHandler, `catalog.item-cat_generated`, {
        type: "RecordCatalogItemAliases",
        catalogItemId: "cat_generated" as never,
        aliasLanguageCode: "en",
        aliases: [
          {
            aliasHash: "alias-generated",
            aliasText: "Cacnea",
            normalizedAliasText: "cacnea",
            aliasType: "generated-translation",
            confidence: "generated",
            broad: false,
            providerKey: "tcgdex",
            sourceCategory: "machine-translation",
          },
        ] as never,
        resolvedAliasHash: "resolved-generated",
        resolverVersion: 1,
        resolvedAt: "2026-06-16T00:00:00.000Z",
      });
      await drainContextProcesses({ subscriptionRunners });

      const ids = await searchItemIds("Cacnea");
      // The official English title item outranks the generated-alias item.
      expect(ids[0]).toBe(aliasSeed.englishItemId);
      expect(ids.indexOf(aliasSeed.englishItemId)).toBeLessThan(ids.indexOf("cat_generated"));
    });

    it("removes a revoked alias from search on the retraction fact and on rebuild", async () => {
      await seedAliasFixture();
      await recordJapaneseItemAliases(
        [
          {
            aliasHash: "alias-cacnea-en",
            aliasText: "Cacnea",
            normalizedAliasText: "cacnea",
            aliasType: "official-equivalent",
            confidence: "high",
            broad: false,
            providerKey: "tcgdex",
            sourceCategory: "provider-same-id-localized-endpoint",
          },
        ],
        "resolved-cacnea-1",
      );
      await drainContextProcesses({ subscriptionRunners });
      expect(await searchItemIds("Cacnea")).toContain(aliasSeed.japaneseItemId);

      const storedTerms = async () =>
        (
          await pools.discovery.query<{ term: string }>(
            `SELECT term FROM discovery_search_item_identity_terms WHERE catalog_item_id = $1 ORDER BY term`,
            [aliasSeed.japaneseItemId],
          )
        ).rows.map((row) => row.term);
      expect(await storedTerms()).toEqual(["base", "cacnea"]);
      const priorAliasSetting = process.env.DISCOVERY_ALIAS_SEARCH;
      process.env.DISCOVERY_ALIAS_SEARCH = "disabled";
      try {
        await rebuildSearchIndex();
        expect(await storedTerms()).toEqual(["base"]);
        await verifyDiscoverySearchIdentityTerms(pools.discovery);
      } finally {
        if (priorAliasSetting === undefined) delete process.env.DISCOVERY_ALIAS_SEARCH;
        else process.env.DISCOVERY_ALIAS_SEARCH = priorAliasSetting;
      }
      await rebuildSearchIndex();
      expect(await storedTerms()).toEqual(["base", "cacnea"]);

      // Retraction: empty resolved fact for the same (item, language).
      await recordJapaneseItemAliases([], "resolved-cacnea-empty");
      await drainContextProcesses({ subscriptionRunners });

      const afterRevoke = await searchItemIds("Cacnea");
      expect(afterRevoke).not.toContain(aliasSeed.japaneseItemId);
      // The Japanese card itself is unaffected for native queries.
      expect(await searchItemIds("サボネア")).toEqual([aliasSeed.japaneseItemId]);

      // Negative projection on rebuild: rebuilding the index keeps the alias gone.
      await rebuildSearchIndex();
      expect(await searchItemIds("Cacnea")).not.toContain(aliasSeed.japaneseItemId);
      expect(await storedTerms()).toEqual(["base"]);
      await verifyDiscoverySearchIdentityTerms(pools.discovery);

      const aliasRow = await pools.discovery.query<{ resolved_aliases: unknown }>(
        `SELECT resolved_aliases FROM discovery_search_catalog_items WHERE catalog_item_id = $1`,
        [aliasSeed.japaneseItemId],
      );
      expect(aliasRow.rows[0]?.resolved_aliases).toEqual({});
    });
  });

  describe("search interpretation over the projected Catalog taxonomy", () => {
    const { condition, gradingCompany, grade } = catalogSeedIds.dimensions;
    const companyParam = `dimension.${gradingCompany.dimensionId}`;
    const gradeParam = `dimension.${grade.dimensionId}`;
    // Values copied from the Catalog seed (pinned by search-interpretation.test.ts), projected
    // through real Catalog commands into Discovery's option mirror.
    const seedTaxonomy = [
      {
        dimension: condition,
        key: "condition",
        name: "Condition",
        valueKind: "ordered" as const,
        options: [
          ["pristine", "pristine", "Pristine", 7],
          ["mint", "mint", "Mint", 6],
          ["nearMint", "near-mint", "Near Mint", 5],
          ["excellent", "excellent", "Excellent", 4],
          ["good", "good", "Good", 3],
          ["poor", "poor", "Poor", 2],
          ["damaged", "damaged", "Damaged", 1],
        ],
      },
      {
        dimension: gradingCompany,
        key: "grading-company",
        name: "Grading Company",
        valueKind: "unordered" as const,
        options: ["psa", "bgs", "cgc", "sgc", "ace", "tag"].map(
          (code) => [code, code, code.toUpperCase(), null] as const,
        ),
      },
      {
        dimension: grade,
        key: "grade",
        name: "Grade",
        valueKind: "numeric" as const,
        options: [
          ["pristine10", "pristine-10", "Pristine 10", 10.5],
          ["gemMint10", "gem-mint-10", "Gem Mint 10", 10],
          ["mint95", "mint-9.5", "Mint 9.5", 9.5],
          ["mint9", "mint-9", "Mint 9", 9],
        ],
      },
    ] as const;
    const psa = { dimensionId: gradingCompany.dimensionId, optionId: gradingCompany.optionIds.psa };
    const gemMint10 = { dimensionId: grade.dimensionId, optionId: grade.optionIds.gemMint10 };
    const pristine10 = { dimensionId: grade.dimensionId, optionId: grade.optionIds.pristine10 };
    const nearMint = { dimensionId: condition.dimensionId, optionId: condition.optionIds.nearMint };

    async function addOption(dimensionId: string, optionId: string, code: string, label: string, value: number | null) {
      await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${dimensionId}`, {
        type: "AddOption",
        optionId: optionId as never,
        code,
        label: l10n(label),
        numericValue: value,
      });
    }

    async function seedInterpretationFixture() {
      for (const { dimension, key, name, valueKind, options } of seedTaxonomy) {
        await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${dimension.dimensionId}`, {
          type: "CreateDimension",
          dimensionId: dimension.dimensionId as never,
          key,
          name: l10n(name),
          description: l10n(name),
          valueKind,
        });
        for (const [optionKey, code, label, value] of options) {
          const optionIds: Record<string, string> = dimension.optionIds;
          await addOption(dimension.dimensionId, optionIds[optionKey], code, label, value);
        }
        await sendCommand(catalogServices.dimensions.commandHandler, `catalog.dimension-${dimension.dimensionId}`, {
          type: "ActivateDimension",
        });
      }
      await drainContextProcesses({ subscriptionRunners });
      await pools.discovery.query(
        `INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, title, subtitle, status)
         VALUES ('interp_charizard', 'interp-charizard', 'Charizard', 'Base Set 4/102', 'active')`,
      );
      await rebuildSearchIndex();
      await pools.discovery.query(
        `UPDATE discovery_search_items SET dimension_filter_values = $1::jsonb WHERE catalog_item_id = 'interp_charizard'`,
        [JSON.stringify([psa, gemMint10, pristine10, nearMint])],
      );
      await pools.discovery.query(
        `INSERT INTO discovery_market_accounts (account_id) VALUES ('interp-seller') ON CONFLICT DO NOTHING`,
      );
      for (const [id, price, options] of [
        ["interp_psa_10", "500", [psa, gemMint10]],
        ["interp_psa_pristine", "900", [psa, pristine10]],
        ["interp_raw", "40", [nearMint]],
      ] as const) {
        await pools.discovery.query(
          `INSERT INTO discovery_market_listings
           (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, price_currency_code,
            listing_stream_version, quantity_cap, supply_total_quantity, active_held_quantity, status, product_measure_snapshot, selected_options)
           VALUES ($1, 'interp-seller', $1, 'interp_charizard', $1, $2, 'USD', 1, 4, 10, 2, 'active', '{}', $3::jsonb)`,
          [id, price, JSON.stringify(options)],
        );
      }
      await refreshAllSearchIndexMarketSignals(pools.discovery);
    }

    async function searchApi(params: URLSearchParams) {
      const response = await app.request(`/api/marketplace/items?${params.toString()}`);
      expect(response.status).toBe(200);
      return response.json();
    }

    function canonical(search: string, filters: readonly [string, string][], interpreted: string) {
      const params = new URLSearchParams({ search, includeTotal: "true", interpreted });
      for (const [key, value] of filters) params.append(key, value);
      return params;
    }

    it.each([
      ["typo plus PSA 10", "charzard psa 10", "charzard", "corrected"],
      ["nickname plus grade", "zard psa 10", "zard", "lexical"],
      ["collector number kept", "charizard 4/102 psa 10", "charizard 4/102", "lexical"],
    ])(
      "direct API and canonical URL agree on final rows and the true variant price: %s",
      async (_name, search, remainder, mode) => {
        await seedInterpretationFixture();
        const direct = await searchApi(new URLSearchParams({ search, includeTotal: "true" }));
        expect(direct).toMatchObject({
          retrievalMode: mode,
          nextCursor: null,
          interpretation: {
            remainingQuery: remainder,
            applied: [
              { param: companyParam, optionId: psa.optionId, label: "PSA" },
              { param: gradeParam, optionId: gemMint10.optionId, label: "Gem Mint 10" },
            ],
          },
        });
        expect(direct.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
          "interp_charizard",
        ]);
        expect(direct.items[0].market_summary).toMatchObject({ lowest_price_amount: "500", active_listing_count: 1 });

        const marked = await searchApi(
          canonical(
            remainder,
            [
              [companyParam, psa.optionId],
              [gradeParam, gemMint10.optionId],
            ],
            `${companyParam},${gradeParam}`,
          ),
        );
        expect(marked).not.toHaveProperty("interpretation");
        expect(marked.items).toEqual(direct.items);
      },
    );

    it("names Pristine 10 only by its full label and never for a bare 10", async () => {
      await seedInterpretationFixture();
      const pristine = await searchApi(new URLSearchParams({ search: "charizard pristine 10" }));
      expect(pristine.interpretation.applied).toEqual([
        { param: gradeParam, optionId: pristine10.optionId, label: "Pristine 10" },
      ]);
      expect(pristine.items[0].market_summary).toMatchObject({ lowest_price_amount: "900" });
      const bare = await searchApi(new URLSearchParams({ search: "charizard psa 10" }));
      expect(bare.interpretation.applied.map((value: { label: string }) => value.label)).toEqual([
        "PSA",
        "Gem Mint 10",
      ]);
    });

    it("explicit filters win: a different value stays literal and an equal value is consumed silently", async () => {
      await seedInterpretationFixture();
      const different = new URLSearchParams({ search: "charizard bgs 10" });
      different.append(companyParam, psa.optionId);
      const literal = await searchApi(different);
      expect(literal).not.toHaveProperty("interpretation");
      expect(literal.items).toEqual([]);

      const japanese = await searchApi(new URLSearchParams({ search: "charizard japanese", language: "en" }));
      expect(japanese).not.toHaveProperty("interpretation");

      const equal = new URLSearchParams({ search: "charizard psa 10" });
      equal.append(companyParam, psa.optionId);
      const consumed = await searchApi(equal);
      expect(consumed.interpretation).toEqual({
        remainingQuery: "charizard",
        applied: [{ param: gradeParam, optionId: gemMint10.optionId, label: "Gem Mint 10" }],
      });
    });

    it("ORs a test-only equal-valued Grade, keeps collisions literal, and ignores inactive options", async () => {
      await seedInterpretationFixture();
      await addOption(grade.dimensionId, "interp_test_ten", "test-ten", "Test Ten", 10);
      await addOption(condition.dimensionId, "interp_test_collision", "bgs", "BGS", null);
      await drainContextProcesses({ subscriptionRunners });

      const equalValued = await searchApi(new URLSearchParams({ search: "charizard psa 10" }));
      expect(equalValued.interpretation.applied.map((value: { optionId: string }) => value.optionId)).toEqual([
        psa.optionId,
        gemMint10.optionId,
        "interp_test_ten",
      ]);
      expect(equalValued.items.map((item: { catalog_item_id: string }) => item.catalog_item_id)).toEqual([
        "interp_charizard",
      ]);

      expect(await searchApi(new URLSearchParams({ search: "charizard bgs 10" }))).not.toHaveProperty("interpretation");

      await pools.discovery.query(
        `UPDATE discovery_search_catalog_dimension_options SET status = 'inactive' WHERE option_id = $1`,
        [psa.optionId],
      );
      expect(await searchApi(new URLSearchParams({ search: "charizard psa 10" }))).not.toHaveProperty("interpretation");
    });
  });
});

async function seedSearchIndexRegressionFixture() {
  const handlers = buildDiscoverySearchItemProjectionHandlers(pools.discovery);
  let position = 0;
  const project = async (type: string, data: Record<string, unknown>, streamId: string) => {
    const handler = handlers[type];
    if (!handler) throw new Error(`Search Index fixture handler is missing: ${type}`);
    await handler(projectionEvent(type, data, streamId, ++position));
  };

  await project(
    "catalog.field.created",
    {
      fieldId: "fld_search_finish",
      key: "finish",
      name: l10n("Finish"),
      valueType: "string",
      behavior: { filterable: true },
    },
    "catalog.field-fld_search_finish",
  );
  for (const category of [
    { id: "cat_search_north", name: "North Cards" },
    { id: "cat_search_south", name: "South Cards" },
  ]) {
    const streamId = `catalog.category-${category.id}`;
    await project("catalog.category.created", { categoryId: category.id, name: l10n(category.name) }, streamId);
    await project("catalog.category.published", {}, streamId);
  }
  for (const blueprint of [
    { id: "bpr_search_standard", name: "Standard Cards" },
    { id: "bpr_search_special", name: "Special Cards" },
  ]) {
    await project(
      "catalog.blueprint.created",
      { blueprintId: blueprint.id, name: l10n(blueprint.name) },
      `catalog.blueprint-${blueprint.id}`,
    );
  }
  const items = [
    {
      id: "cat_search_01_title",
      title: "Zulu Ember",
      subtitle: null,
      description: "Title fixture",
      tags: ["Featured"],
      blueprintId: "bpr_search_standard",
      categoryId: "cat_search_north",
      finish: "Glossy",
    },
    {
      id: "cat_search_02_subtitle",
      title: "Bravo Card",
      subtitle: "Ember",
      description: "Subtitle fixture",
      tags: ["Regular"],
      blueprintId: "bpr_search_standard",
      categoryId: "cat_search_north",
      finish: "Matte",
    },
    {
      id: "cat_search_03_description",
      title: "Alpha Card",
      subtitle: null,
      description: "Ember",
      tags: ["Featured"],
      blueprintId: "bpr_search_special",
      categoryId: "cat_search_south",
      finish: "Textured",
    },
    {
      id: "cat_search_04_tag",
      title: "Charlie Card",
      subtitle: null,
      description: "Tag fixture",
      tags: ["Ember", "Regular"],
      blueprintId: "bpr_search_special",
      categoryId: "cat_search_south",
      finish: "Plain",
    },
  ];
  for (const item of items) {
    const streamId = `catalog.item-${item.id}`;
    await project(
      "catalog.catalog-item.created",
      {
        itemId: item.id,
        languageCode: "en",
        title: l10n(item.title),
        subtitle: item.subtitle ? l10n(item.subtitle) : null,
        description: l10n(item.description),
      },
      streamId,
    );
    await project("catalog.catalog-item.blueprint-assigned", { blueprintId: item.blueprintId }, streamId);
    await project("catalog.catalog-item.category-assigned", { categoryId: item.categoryId }, streamId);
    await project(
      "catalog.catalog-item.field-value-set",
      { fieldId: "fld_search_finish", value: item.finish },
      streamId,
    );
    await project("catalog.catalog-item.tags-set", { tags: item.tags }, streamId);
    await project("catalog.catalog-item.published", { blueprintId: item.blueprintId }, streamId);
  }
  return handlers;
}

async function loadSearchIndexRow(catalogItemId: string): Promise<Record<string, unknown> | undefined> {
  const result = await pools.discovery.query<{ row: Record<string, unknown> }>(
    `SELECT to_jsonb(item) AS row
     FROM discovery_search_items AS item
     WHERE catalog_item_id = $1`,
    [catalogItemId],
  );
  return result.rows[0]?.row;
}

function projectionEvent(
  type: string,
  data: Record<string, unknown>,
  streamId: string,
  globalPosition: number,
): TransportEvent {
  const recordedAt = `2026-07-23T03:00:${String(globalPosition).padStart(2, "0")}.000Z`;
  return buildTransportEvent(type, data, {
    id: `evt_search_index_${globalPosition}_${type.replaceAll(".", "_")}`,
    streamId,
    streamVersion: globalPosition,
    globalPosition: String(globalPosition),
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
    timing: { occurredAt: recordedAt, recordedAt },
  });
}

function productContentsResolvedEvent(input: {
  containerCatalogItemId: string;
  containedCatalogItemId: string;
}): TransportEvent {
  return buildTransportEvent(
    "catalog.product-contents.resolved",
    {
      containerCatalogItemId: input.containerCatalogItemId,
      containerProductId: null,
      lines: [
        {
          lineId: "line_1",
          containerCatalogItemId: input.containerCatalogItemId,
          containerProductId: null,
          containedCatalogItemId: input.containedCatalogItemId,
          containedProductId: null,
          contentTypeId: "pct_included_item",
          contentTypeDiscoverySearchWeight: 0.5,
          resolutionStatus: "resolved",
        },
      ],
      resolvedFactHash: "hash",
      resolverVersion: 1,
      resolvedAt: "2026-07-02T00:00:00.000Z",
    },
    {
      id: "evt_contents",
      streamId: `catalog.product-contents-${input.containerCatalogItemId}`,
      tenantId: "tnt_test",
      audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
      timing: { occurredAt: "2026-07-02T00:00:00.000Z", recordedAt: "2026-07-02T00:00:00.000Z" },
    },
  );
}

function displayIdentityResolvedEvent(input: {
  catalogItemId: string;
  title: string;
  subtitle: string | null;
}): TransportEvent {
  return buildTransportEvent(
    "catalog.catalog-item.display-identity-resolved",
    {
      catalogItemId: input.catalogItemId,
      languageCode: "en",
      title: input.title,
      subtitle: input.subtitle,
    },
    {
      id: `evt_identity_${input.catalogItemId}`,
      streamId: `catalog.item-${input.catalogItemId}`,
      streamVersion: 2,
      globalPosition: "2",
      tenantId: "tnt_test",
      audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
      timing: { occurredAt: "2026-07-02T00:00:00.000Z", recordedAt: "2026-07-02T00:00:00.000Z" },
    },
  );
}

function catalogItemPublishedEvent(catalogItemId: string): TransportEvent {
  return buildTransportEvent(
    "catalog.catalog-item.published",
    { blueprintId: null },
    {
      id: `evt_publish_${catalogItemId}`,
      streamId: `catalog.item-${catalogItemId}`,
      streamVersion: 2,
      globalPosition: "2",
      tenantId: "tnt_test",
      audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
      timing: { occurredAt: "2026-07-02T00:00:00.000Z", recordedAt: "2026-07-02T00:00:00.000Z" },
    },
  );
}
