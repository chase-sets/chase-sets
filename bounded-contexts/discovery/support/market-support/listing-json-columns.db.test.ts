import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { module as discoveryModule } from "../../index";
import { refreshAllSearchIndexMarketSignals } from "../../features/search/read-model/market-signals";
import { buildDiscoveryMarketProjectionHandlers } from "./projection";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Discovery market listing json column DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const snapshot = { productId: "cat_one::raw", weightOunces: 1 };
const gradedCard = { gradingCompany: "PSA", grade: "10", certificationNumber: null };

describeDb("Discovery market listing json columns on Postgres", () => {
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "discovery_listing_json_columns");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).discovery;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ discovery: pool });
    await pool.query(realtimeOutboxSchemaSql);
    await bootstrapContextDatabase(discoveryModule, pool);
    await pool.query(`
      INSERT INTO discovery_market_accounts
        (account_id, seller_slug, seller_display_name, status, status_stream_version, seller_listing_availability_status)
      VALUES ('acc_seller', 'seller-one', 'Seller', 'active', 1, 'available')`);
  });
  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  async function created(listingId: string, data: Record<string, unknown>) {
    await buildDiscoveryMarketProjectionHandlers(pool)["marketplace.listing.created"]!(
      buildTransportEvent(
        "marketplace.listing.created",
        {
          listingId,
          accountId: "acc_seller",
          inventoryItemId: `inv_${listingId}`,
          catalogItemId: "cat_one",
          productId: "cat_one::raw",
          itemTitle: "Item",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: listingId,
          storageLocationName: null,
          shipFromCode: null,
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          ...data,
        },
        {
          id: `evt_${listingId}`,
          streamId: `marketplace.listing-${listingId}`,
          streamVersion: 1,
          globalPosition: "1",
          timing: { occurredAt: "2026-12-17T00:00:00.000Z", recordedAt: "2026-12-17T00:00:00.000Z" },
        },
      ),
    );
  }

  async function stored() {
    const result = await pool.query<{
      listing_id: string;
      snapshot_type: string | null;
      product_measure_snapshot: unknown;
      graded_type: string | null;
      graded_card: unknown;
    }>(
      `SELECT listing_id,
              jsonb_typeof(product_measure_snapshot) AS snapshot_type,
              product_measure_snapshot,
              jsonb_typeof(graded_card) AS graded_type,
              graded_card
         FROM discovery_market_listings
        ORDER BY listing_id`,
    );
    return Object.fromEntries(result.rows.map(({ listing_id, ...row }) => [listing_id, row]));
  }

  it("writes a created listing's shipping measures and graded card as objects or SQL NULL", async () => {
    await created("lst_payload", { productMeasureSnapshot: snapshot, gradedCard });
    await created("lst_null", { productMeasureSnapshot: null, gradedCard: null });
    await created("lst_missing", {});

    expect(await stored()).toEqual({
      lst_missing: { snapshot_type: null, product_measure_snapshot: null, graded_type: null, graded_card: null },
      lst_payload: {
        snapshot_type: "object",
        product_measure_snapshot: snapshot,
        graded_type: "object",
        graded_card: gradedCard,
      },
      lst_null: { snapshot_type: null, product_measure_snapshot: null, graded_type: null, graded_card: null },
    });
  });

  it("gives a listing created without a measure the one Catalog publishes next, and keeps it", async () => {
    await created("lst_waiting", {});
    expect((await stored()).lst_waiting).toMatchObject({ product_measure_snapshot: null });

    const resolved = buildTransportEvent(
      "catalog.catalog-item.product-measures-resolved",
      { catalogItemId: "cat_one", products: [snapshot, { ...snapshot, productId: "cat_one::graded" }] },
      {
        id: "evt_measures",
        streamId: "catalog.product-measures-cat_one",
        streamVersion: 1,
        globalPosition: "2",
        timing: { occurredAt: "2026-12-18T00:00:00.000Z", recordedAt: "2026-12-18T00:00:00.000Z" },
      },
    );
    await buildDiscoveryMarketProjectionHandlers(pool)["catalog.catalog-item.product-measures-resolved"]!(resolved);
    expect((await stored()).lst_waiting).toMatchObject({ product_measure_snapshot: snapshot });

    // The same listing event delivered again takes nothing away.
    await created("lst_waiting", {});
    expect((await stored()).lst_waiting).toMatchObject({ product_measure_snapshot: snapshot });
  });
  const backfillId = "20261217_discovery_market_listing_json_objects";

  async function ledgerRows() {
    const result = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM bounded_context_schema_migrations WHERE migration_id = $1",
      [backfillId],
    );
    return Number(result.rows[0]?.count);
  }

  // The fresh bootstrap in beforeEach already recorded the migration on empty tables. Removing
  // its ledger row stands in for a database that predates it; the runner then applies it once.
  async function bootstrapBeforeBackfill() {
    expect(await ledgerRows()).toBe(1);
    await pool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [backfillId]);
    await bootstrapContextDatabase(discoveryModule, pool);
  }

  async function insertListing(
    listingId: string,
    catalogItemId: string,
    priceAmount: string,
    snapshotSql: string,
    gradedCardSql = "NULL",
  ) {
    await pool.query(
      `INSERT INTO discovery_market_listings
         (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
          item_title, price_amount, price_currency_code, listing_stream_version, quantity_cap, supply_total_quantity,
          active_held_quantity, status, product_measure_snapshot, graded_card)
       VALUES ($1, $1, $2, 'acc_seller', $1, $2, $2 || '::raw', 'Item', $3, 'USD', 1, 1, 1, 0, 'active',
               ${snapshotSql}, ${gradedCardSql})`,
      [listingId, catalogItemId, priceAmount],
    );
  }

  it("converts JSON text and JSON null through the ledgered migration exactly once", async () => {
    const snapshotText = `to_jsonb('${JSON.stringify(snapshot)}'::text)`;
    const snapshotObject = `'${JSON.stringify(snapshot)}'::jsonb`;
    const gradedObject = `'${JSON.stringify(gradedCard)}'::jsonb`;
    await insertListing("lst_text", "cat_one", "1.00", snapshotText, "'null'::jsonb");
    await insertListing("lst_null", "cat_one", "1.00", "'null'::jsonb", gradedObject);
    await insertListing("lst_malformed", "cat_one", "1.00", "to_jsonb('{'::text)");
    await insertListing("lst_array_text", "cat_one", "1.00", "to_jsonb('[1]'::text)");
    await insertListing("lst_object", "cat_one", "1.00", snapshotObject, gradedObject);
    await insertListing("lst_absent", "cat_one", "1.00", "NULL");

    await bootstrapBeforeBackfill();

    const absent = { snapshot_type: null, product_measure_snapshot: null, graded_type: null, graded_card: null };
    const converted = {
      lst_absent: absent,
      lst_array_text: absent,
      lst_malformed: absent,
      lst_null: { snapshot_type: null, product_measure_snapshot: null, graded_type: "object", graded_card: gradedCard },
      lst_object: {
        snapshot_type: "object",
        product_measure_snapshot: snapshot,
        graded_type: "object",
        graded_card: gradedCard,
      },
      lst_text: { snapshot_type: "object", product_measure_snapshot: snapshot, graded_type: null, graded_card: null },
    };
    expect(await stored()).toEqual(converted);
    expect(await ledgerRows()).toBe(1);

    // Recorded once: a later boot leaves a row an older writer adds afterwards untouched.
    await insertListing("lst_late", "cat_one", "1.00", "'null'::jsonb");
    await bootstrapContextDatabase(discoveryModule, pool);
    expect(await ledgerRows()).toBe(1);
    expect(await stored()).toEqual({
      ...converted,
      lst_late: { snapshot_type: "null", product_measure_snapshot: null, graded_type: null, graded_card: null },
    });
  });

  it("recomputes the search price and stock of items whose listings the backfill hides", async () => {
    await pool.query(
      `INSERT INTO discovery_search_items (catalog_item_id, slug, status)
       VALUES ('cat_mixed', 'cat-mixed', 'active'), ('cat_invalid', 'cat-invalid', 'active'), ('cat_valid', 'cat-valid', 'active')`,
    );
    const snapshotObject = `'${JSON.stringify(snapshot)}'::jsonb`;
    await insertListing("lst_mixed_cheap_null", "cat_mixed", "1.00", "'null'::jsonb");
    await insertListing("lst_mixed_valid", "cat_mixed", "5.00", snapshotObject);
    await insertListing("lst_invalid_null", "cat_invalid", "2.00", "'null'::jsonb");
    await insertListing("lst_invalid_malformed", "cat_invalid", "3.00", "to_jsonb('{'::text)");
    await insertListing("lst_valid", "cat_valid", "4.00", `to_jsonb('${JSON.stringify(snapshot)}'::text)`);
    await refreshAllSearchIndexMarketSignals(pool);

    async function signals() {
      const result = await pool.query<{
        catalog_item_id: string;
        lowest_price_amount: string | null;
        visible_quantity: number | null;
      }>(
        `SELECT catalog_item_id, lowest_price_amount::text AS lowest_price_amount, visible_quantity
           FROM discovery_search_items ORDER BY catalog_item_id`,
      );
      return result.rows;
    }
    // The search in-stock filter's condition on the persisted signal.
    async function inStock() {
      const result = await pool.query<{ catalog_item_id: string }>(
        "SELECT catalog_item_id FROM discovery_search_items WHERE visible_quantity > 0 ORDER BY catalog_item_id",
      );
      return result.rows.map((row) => row.catalog_item_id);
    }

    expect(await signals()).toEqual([
      { catalog_item_id: "cat_invalid", lowest_price_amount: "2.00", visible_quantity: 2 },
      { catalog_item_id: "cat_mixed", lowest_price_amount: "1.00", visible_quantity: 2 },
      { catalog_item_id: "cat_valid", lowest_price_amount: "4.00", visible_quantity: 1 },
    ]);

    await bootstrapBeforeBackfill();

    expect(await signals()).toEqual([
      { catalog_item_id: "cat_invalid", lowest_price_amount: null, visible_quantity: null },
      { catalog_item_id: "cat_mixed", lowest_price_amount: "5.00", visible_quantity: 1 },
      { catalog_item_id: "cat_valid", lowest_price_amount: "4.00", visible_quantity: 1 },
    ]);
    expect(await inStock()).toEqual(["cat_mixed", "cat_valid"]);
  });
});
