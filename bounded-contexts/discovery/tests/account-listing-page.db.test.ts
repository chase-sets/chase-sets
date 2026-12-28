import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { module as discoveryModule } from "../index";
import {
  DISCOVERY_ACCOUNT_LISTING_COUNT_BOUND,
  DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE,
  getDiscoveryPublicAccountBySlug,
} from "../support/market-support/queries";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Discovery account listing page DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const LARGE_SELLER_LISTINGS = 5_000;
const visibleIndex = "discovery_market_listings_account_visible_idx";
const visibleIndexMigration = "20261225_discovery_market_listings_account_visible_idx";

type PlanNode = Readonly<{
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: readonly PlanNode[];
}>;

function rowsRead(node: PlanNode, table: string): number {
  const own =
    node["Relation Name"] === table
      ? (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0)) *
        node["Actual Loops"]
      : 0;
  return (node.Plans ?? []).reduce((total, child) => total + rowsRead(child, table), own);
}

describeDb("Discovery account listing pages on Postgres", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "discovery_account_listing_page");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).discovery;
    await resetMultiContextTestSchemas({ discovery: pool });
    await pool.query(realtimeOutboxSchemaSql);
    await bootstrapContextDatabase(discoveryModule, pool);
    await seed(pool);
  }, 120_000);

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  // Every Listing the account shows, in the order the page had before it was cut into pages.
  const everyListing = async (accountId: string) =>
    (
      await pool.query<{ listing_id: string }>(
        `SELECT listing.listing_id
         FROM discovery_market_listings AS listing
         JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id
         WHERE listing.account_id = $1
           AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(listing.quantity_cap, GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0), 0)) > 0
         ORDER BY listing.updated_at DESC, listing.price_currency_code ASC NULLS LAST,
           listing.price_amount::numeric ASC, listing.listing_id ASC`,
        [accountId],
      )
    ).rows.map((row) => row.listing_id);

  it("reaches every visible listing once, in order, through ties in time, currency and price", async () => {
    const expected = await everyListing("acc_mixed");
    expect(expected.length).toBeGreaterThan(3 * DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE);
    const seen: string[] = [];
    let after: string | undefined;
    do {
      const page = (await getDiscoveryPublicAccountBySlug(pool, "mixed", { listingsAfter: after }))!;
      expect(page.active_listing_count).toBe(expected.length);
      expect(page.listings.length).toBeLessThanOrEqual(DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE);
      expect(page.listings.length).toBeGreaterThan(0);
      seen.push(...page.listings.map((listing) => listing.listing_id));
      after = page.next_listing_cursor ?? undefined;
    } while (after && seen.length <= expected.length);
    expect(seen).toEqual(expected);
    expect(seen.filter((id) => id.startsWith("hidden"))).toEqual([]);
  });

  it("reads the first page for a cursor it did not write", async () => {
    const first = await getDiscoveryPublicAccountBySlug(pool, "mixed");
    for (const listingsAfter of ["", "nonsense", "1~USD~1.00", "1~USD~1.00~a b", "1~USD~1.00~a~b", "-1~USD~1.00~a"]) {
      expect(await getDiscoveryPublicAccountBySlug(pool, "mixed", { listingsAfter }), listingsAfter).toEqual(first);
    }
  });

  it("counts every listing, or stops at the bound when asked to", async () => {
    const count = async (slug: string, boundedListingCount: boolean) =>
      (await getDiscoveryPublicAccountBySlug(pool, slug, { boundedListingCount }))!.active_listing_count;
    expect(await count("large", false)).toBe(LARGE_SELLER_LISTINGS);
    expect(await count("large", true)).toBeNull();
    expect(await count("at-bound", true)).toBe(DISCOVERY_ACCOUNT_LISTING_COUNT_BOUND);
    expect(await count("mixed", true)).toBe(await count("mixed", false));
  });

  it("shows no listings, and counts none, for a seller who is away or suspended", async () => {
    for (const slug of ["away", "suspended"]) {
      for (const boundedListingCount of [false, true]) {
        expect(await getDiscoveryPublicAccountBySlug(pool, slug, { boundedListingCount }), slug).toMatchObject({
          active_listing_count: 0,
          listings: [],
          next_listing_cursor: null,
        });
      }
    }
  });

  it("reads a page's worth of a large seller's listings, and a live read no more than the bound", async () => {
    const reads: Array<{ sql: string; listings: number }> = [];
    const db: PgQueryable = {
      async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        const explained = await pool.query<{ "QUERY PLAN": readonly [{ Plan: PlanNode }] }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
          params,
        );
        reads.push({ sql, listings: rowsRead(explained.rows[0]!["QUERY PLAN"][0].Plan, "discovery_market_listings") });
        return pool.query<Row>(sql, params);
      },
    };
    const middle = `${Date.parse("2026-05-01T00:00:00Z") * 1000 - 2_500_000_000}~USD~1.00~large_2500`;
    for (const [slug, listingsAfter] of [
      ["large", undefined],
      ["large", middle],
      ["away", undefined],
    ] as const) {
      reads.length = 0;
      const page = await getDiscoveryPublicAccountBySlug(db, slug, { listingsAfter, boundedListingCount: true });
      expect(page!.listings).toHaveLength(slug === "large" ? DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE : 0);
      if (listingsAfter) expect(page!.listings[0]!.listing_id).toBe("large_2501");
      const listingReads = reads.filter(({ sql }) => sql.includes("FROM discovery_market_listings AS listing"));
      expect(listingReads).toHaveLength(2);
      // The reads run at once, so they are told apart by what they select, not by when they end.
      const cards = listingReads.find(({ sql }) => sql.includes("AS listing_cursor"));
      const count = listingReads.find(({ sql }) => sql.includes("AS count"));
      expect(cards!.listings, `${slug} page`).toBeLessThanOrEqual(2 * DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE);
      expect(count!.listings, `${slug} count`).toBeLessThanOrEqual(DISCOVERY_ACCOUNT_LISTING_COUNT_BOUND + 1);
      if (slug === "away") expect(cards!.listings + count!.listings).toBe(0);
    }
  });

  it("replaces an interrupted index build when bootstrap retries, then leaves the index alone", async () => {
    const index = async () =>
      (
        await pool.query<{ oid: number; valid: boolean; definition: string }>(
          `SELECT indexrelid AS oid, indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition
           FROM pg_index WHERE indexrelid = '${visibleIndex}'::regclass`,
        )
      ).rows[0];
    await pool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [visibleIndexMigration]);
    await pool.query(`DROP INDEX CONCURRENTLY ${visibleIndex}`);
    // A failed unique build leaves the same invalid index as an interrupted build.
    await expect(
      pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${visibleIndex} ON discovery_market_listings (account_id)`),
    ).rejects.toThrow(/could not create unique index/);
    expect((await index())?.valid).toBe(false);

    await bootstrapContextDatabase(discoveryModule, pool);
    const rebuilt = await index();
    expect(rebuilt?.valid).toBe(true);
    expect(rebuilt?.definition).toContain("(account_id, updated_at DESC) WHERE");

    await bootstrapContextDatabase(discoveryModule, pool);
    expect(await index()).toEqual(rebuilt);
  });
});

async function seed(pool: PgTransactionalPool): Promise<void> {
  const columns = `(listing_id, listing_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
      price_amount, price_currency_code, listing_stream_version, product_measure_snapshot, status, quantity_cap,
      supply_total_quantity, active_held_quantity, updated_at)`;
  await pool.query(`
    INSERT INTO discovery_market_accounts (account_id, seller_slug, status, seller_listing_availability_status) VALUES
      ('acc_mixed', 'mixed', 'active', 'available'), ('acc_large', 'large', 'active', 'available'),
      ('acc_bound', 'at-bound', 'active', 'available'), ('acc_away', 'away', 'active', 'unavailable'),
      ('acc_suspended', 'suspended', 'suspended', 'available');
    INSERT INTO discovery_item_detail_pages (catalog_item_id, slug, status)
    SELECT 'cat_' || n, 'card-' || n, 'active' FROM generate_series(0, 499) AS n;

    -- Four update times a microsecond apart, two currencies and three prices, so every page ends in a tie.
    INSERT INTO discovery_market_listings ${columns}
    SELECT 'mixed_' || n, 'mixed-' || n, 'acc_mixed', 'inv_mixed_' || n, 'cat_' || n % 500, 'prd',
           (ARRAY['2.00', '10.00', '2.0'])[1 + n % 3], (ARRAY['USD', 'CAD'])[1 + n / 3 % 2], 1, '{}', 'active', 3,
           CASE WHEN n % 5 > 0 THEN 2 END, n % 2, '2026-05-01T00:00:00Z'::timestamptz + n / 6 % 4 * interval '1 microsecond'
    FROM generate_series(1, 100) AS n;
    INSERT INTO discovery_market_listings ${columns}
    SELECT 'hidden_' || kind || n, 'hidden-' || kind || n, 'acc_mixed', 'inv_hidden', 'cat_1', 'prd', '2.00', currency,
           version, measure::jsonb, status, cap, supply, held, '2026-05-01T00:00:00Z'::timestamptz + n * interval '1 microsecond'
    FROM (VALUES
      ('ended', 'USD', 1, '{}', 'ended', 1, 1, 0), ('no_currency', NULL, 1, '{}', 'active', 1, 1, 0),
      ('unpublished', 'USD', 0, '{}', 'active', 1, 1, 0), ('unmeasured', 'USD', 1, NULL, 'active', 1, 1, 0),
      ('held', 'USD', 1, '{}', 'active', 5, 2, 2), ('sold_out', 'USD', 1, '{}', 'active', 5, 0, 0),
      ('capped', 'USD', 1, '{}', 'active', 0, 5, 0)
    ) AS kind(kind, currency, version, measure, status, cap, supply, held)
    CROSS JOIN generate_series(0, 4) AS n;

    INSERT INTO discovery_market_listings ${columns}
    SELECT 'large_' || n, 'large-' || n, 'acc_large', 'inv_large_' || n, 'cat_' || n % 500, 'prd', '1.00', 'USD', 1, '{}',
           'active', 1, 1, 0, '2026-05-01T00:00:00Z'::timestamptz - n * interval '1 second'
    FROM generate_series(1, ${LARGE_SELLER_LISTINGS}) AS n;
    -- Sold out most recently, so a page that filtered after reading would read all of these first.
    INSERT INTO discovery_market_listings ${columns}
    SELECT 'sold_' || n, 'sold-' || n, 'acc_large', 'inv_sold_' || n, 'cat_1', 'prd', '1.00', 'USD', 1, '{}',
           'active', 1, 0, 0, '2026-05-02T00:00:00Z'::timestamptz + n * interval '1 second'
    FROM generate_series(1, 1000) AS n;
    INSERT INTO discovery_market_listings ${columns}
    SELECT account || '_' || n, account || '-' || n, account, 'inv_' || account || n, 'cat_1', 'prd', '1.00', 'USD', 1,
           '{}', 'active', 1, 1, 0, '2026-05-01T00:00:00Z'::timestamptz - n * interval '1 second'
    FROM (VALUES ('acc_bound', ${DISCOVERY_ACCOUNT_LISTING_COUNT_BOUND}), ('acc_away', 200), ('acc_suspended', 200))
      AS seller(account, listings)
    CROSS JOIN LATERAL generate_series(1, listings) AS n;

    -- Enough other sellers that scanning the whole table is not the cheapest way to count the large one's.
    INSERT INTO discovery_market_accounts (account_id, seller_slug, status, seller_listing_availability_status)
    SELECT 'small_' || n, 'small-' || n, 'active', 'available' FROM generate_series(1, 3000) AS n;
    INSERT INTO discovery_market_listings ${columns}
    SELECT 'lst_small_' || n, 'lst-small-' || n, 'small_' || n, 'inv_small_' || n, 'cat_1', 'prd', '1.00', 'USD', 1, '{}',
           'active', 1, 1, 0, '2026-05-01T00:00:00Z'::timestamptz - n * interval '1 second'
    FROM generate_series(1, 3000) AS n;

    ANALYZE discovery_market_accounts;
    ANALYZE discovery_market_listings;
    ANALYZE discovery_item_detail_pages;
  `);
}
