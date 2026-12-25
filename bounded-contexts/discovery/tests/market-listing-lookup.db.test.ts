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
import { getDiscoveryItemDetailSellerOverlay } from "../features/item-detail/read-model/queries";
import { module as discoveryModule } from "../index";
import { getDiscoveryPublicListingBySlug } from "../support/market-support/queries";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Discovery market listing lookup DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const UNRELATED_ROWS = 5_000;
const inventoryIndex = "discovery_market_listings_inventory_item_idx";
const inventoryIndexMigration = "20261225_discovery_market_listings_inventory_item_idx";

type PlanNode = Readonly<{
  "Node Type": string;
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

describeDb("Discovery market listing lookups on Postgres", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "discovery_market_listing_lookup");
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

  // Runs each read for real and records how many rows its plan took from a table.
  function measuring(table: string) {
    const reads: Array<{ sql: string; rows: number }> = [];
    const db: PgQueryable = {
      async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        const explained = await pool.query<{ "QUERY PLAN": readonly [{ Plan: PlanNode }] }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
          params,
        );
        reads.push({ sql, rows: rowsRead(explained.rows[0]!["QUERY PLAN"][0].Plan, table) });
        return pool.query<Row>(sql, params);
      },
    };
    return { db, reads };
  }

  const lookup = async (reference: string) =>
    (await getDiscoveryPublicListingBySlug(pool, reference))?.listing_id ?? null;

  it("finds a listing by slug, by id, and by a retired slug's entity id or target slug", async () => {
    expect(await lookup("current-slug")).toBe("lst_direct");
    expect(await lookup("lst_direct")).toBe("lst_direct");
    expect(await lookup("retired-by-id")).toBe("lst_direct");
    expect(await lookup("retired-by-target")).toBe("lst_other");
  });

  it("prefers a slug match, then an id match, then a redirect", async () => {
    expect(await lookup("lst_shadowed")).toBe("lst_slug_clash");
    expect(await lookup("reused-slug")).toBe("lst_reused");
    expect(await lookup("lst_other")).toBe("lst_other");
  });

  it("falls through a hidden direct match to a visible redirect", async () => {
    expect(await lookup("ended-slug")).toBe("lst_direct");
  });

  it("finds nothing for hidden listings, other redirect kinds, empty slugs, and unknown references", async () => {
    for (const reference of ["lst_ended", "retired-to-hidden", "retired-item", "", "missing"]) {
      expect(await lookup(reference), reference).toBeNull();
    }
  });

  it("reads only the matching listings for every kind of public reference", async () => {
    for (const reference of ["current-slug", "lst_direct", "retired-by-id", "retired-by-target", "missing"]) {
      const { db, reads } = measuring("discovery_market_listings");
      await getDiscoveryPublicListingBySlug(db, reference);
      expect(reads, reference).toHaveLength(1);
      expect(reads[0]!.rows, reference).toBeLessThanOrEqual(2);
    }
  });

  const sellerInventory = async (db: PgQueryable) =>
    (
      await getDiscoveryItemDetailSellerOverlay(db, {
        accountId: "acc_seller",
        catalogItemId: "cat_panel",
        selectedListingId: null,
      })
    ).sellerInventoryItems.map(({ item_id, product_summary, available_quantity }) => ({
      item_id,
      product_summary,
      available_quantity,
    }));

  it("shows each stock row's latest listing and what its own active holds leave available", async () => {
    expect(await sellerInventory(pool)).toEqual([
      { item_id: "inv_relisted", product_summary: "Latest, lowest id", available_quantity: 5 },
      { item_id: "inv_unlisted", product_summary: null, available_quantity: 3 },
    ]);
  });

  it.each([
    ["discovery_market_listings", 5],
    ["discovery_market_supply_holds", 5],
  ])("reads only the seller's own stock rows' entries from %s", async (table, limit) => {
    const { db, reads } = measuring(table);
    await sellerInventory(db);
    const inventory = reads.filter(({ sql }) => sql.includes("AS available_quantity"));
    expect(inventory).toHaveLength(1);
    expect(inventory[0]!.rows).toBeGreaterThan(0);
    expect(inventory[0]!.rows).toBeLessThanOrEqual(limit);
  });

  it("replaces an interrupted index build when bootstrap retries, then leaves the index alone", async () => {
    const index = async () =>
      (
        await pool.query<{ oid: number; valid: boolean; definition: string }>(
          `SELECT indexrelid AS oid, indisvalid AS valid, pg_get_indexdef(indexrelid) AS definition
           FROM pg_index WHERE indexrelid = '${inventoryIndex}'::regclass`,
        )
      ).rows[0];
    await pool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [
      inventoryIndexMigration,
    ]);
    await pool.query(`DROP INDEX CONCURRENTLY ${inventoryIndex}`);
    // A failed unique build leaves the same invalid index as an interrupted build.
    await expect(
      pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${inventoryIndex} ON discovery_market_listings (account_id)`),
    ).rejects.toThrow(/could not create unique index/);
    expect((await index())?.valid).toBe(false);

    await bootstrapContextDatabase(discoveryModule, pool);
    const rebuilt = await index();
    expect(rebuilt?.valid).toBe(true);
    expect(rebuilt?.definition).toContain("(inventory_item_id, updated_at DESC)");

    await bootstrapContextDatabase(discoveryModule, pool);
    expect(await index()).toEqual(rebuilt);
  });
});

async function seed(pool: PgTransactionalPool): Promise<void> {
  await pool.query(`
    INSERT INTO discovery_market_accounts (account_id, status) VALUES ('acc_seller', 'active'), ('acc_noise', 'active');

    INSERT INTO discovery_market_listings
      (listing_id, listing_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id, product_summary,
       price_amount, product_measure_snapshot, status, quantity_cap, updated_at)
    SELECT 'lst_noise_' || n, 'noise-' || n, 'acc_noise', 'inv_noise_' || n, 'cat_noise', 'prd_noise', 'Noise',
           '1.00', '{}', 'active', 1, now()
    FROM generate_series(1, ${UNRELATED_ROWS}) AS n;
    INSERT INTO discovery_market_listings
      (listing_id, listing_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id, product_summary,
       price_amount, product_measure_snapshot, status, quantity_cap, updated_at)
    SELECT id, slug, 'acc_seller', inventory, 'cat_panel', 'prd_panel', summary, '1.00', '{}', status, 1,
           updated_at::timestamptz
    FROM (VALUES
      ('lst_direct', 'current-slug', 'inv_direct', 'Direct', 'active', '2026-01-01Z'),
      ('lst_other', 'other-slug', 'inv_other', 'Other', 'active', '2026-01-01Z'),
      ('lst_shadowed', 'shadowed-slug', 'inv_other', 'Shadowed', 'active', '2026-01-01Z'),
      ('lst_slug_clash', 'lst_shadowed', 'inv_other', 'Slug equals an id', 'active', '2026-01-01Z'),
      ('lst_reused', 'reused-slug', 'inv_other', 'Slug equals a retired slug', 'active', '2026-01-01Z'),
      ('lst_ended', 'ended-slug', 'inv_other', 'Ended', 'ended', '2026-01-01Z'),
      ('lst_no_slug', '', 'inv_other', 'No slug', 'active', '2026-01-01Z'),
      ('lst_older', 'older', 'inv_relisted', 'Older', 'active', '2026-01-01Z'),
      ('lst_latest_b', 'latest-b', 'inv_relisted', 'Latest, higher id', 'ended', '2026-01-02Z'),
      ('lst_latest_a', 'latest-a', 'inv_relisted', 'Latest, lowest id', 'ended', '2026-01-02Z')
    ) AS listing(id, slug, inventory, summary, status, updated_at);

    INSERT INTO discovery_slug_redirects (entity_kind, slug, entity_id, target_slug) VALUES
      ('listing', 'retired-by-id', 'lst_direct', 'gone-slug'),
      ('listing', 'retired-by-target', 'lst_gone', 'other-slug'),
      ('listing', 'reused-slug', 'lst_direct', 'current-slug'),
      ('listing', 'lst_other', 'lst_direct', 'current-slug'),
      ('listing', 'ended-slug', 'lst_direct', 'current-slug'),
      ('listing', 'retired-to-hidden', 'lst_ended', 'ended-slug'),
      ('item', 'retired-item', 'lst_direct', 'current-slug');

    INSERT INTO discovery_market_supply_locations
      (storage_location_id, account_id, name, ship_from_code, is_archived, updated_at)
    VALUES ('loc_seller', 'acc_seller', 'Vault', 'US', false, now());
    INSERT INTO discovery_market_supply_items
      (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity,
       last_stream_version, updated_at)
    VALUES ('inv_relisted', 'acc_seller', 'cat_panel', 'prd_panel', 'loc_seller', 8, 1, '2026-01-03Z'),
           ('inv_unlisted', 'acc_seller', 'cat_panel', 'prd_panel', 'loc_seller', 3, 1, '2026-01-02Z'),
           ('inv_held', 'acc_seller', 'cat_panel', 'prd_panel', 'loc_seller', 2, 1, '2026-01-01Z');
    INSERT INTO discovery_market_supply_holds (hold_id, item_id, quantity, status, last_stream_version, updated_at)
    SELECT 'hold_noise_' || n, 'inv_noise_' || n, 1, 'active', 1, now()
    FROM generate_series(1, ${UNRELATED_ROWS}) AS n;
    INSERT INTO discovery_market_supply_holds (hold_id, item_id, quantity, status, last_stream_version, updated_at)
    VALUES ('hold_one', 'inv_relisted', 1, 'active', 1, now()),
           ('hold_two', 'inv_relisted', 2, 'active', 1, now()),
           ('hold_released', 'inv_relisted', 4, 'released', 1, now()),
           ('hold_all', 'inv_held', 2, 'active', 1, now());

    ANALYZE discovery_market_accounts;
    ANALYZE discovery_market_listings;
    ANALYZE discovery_slug_redirects;
    ANALYZE discovery_market_supply_items;
    ANALYZE discovery_market_supply_holds;
  `);
}
