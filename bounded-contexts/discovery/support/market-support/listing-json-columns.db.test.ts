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
import { buildDiscoveryMarketProjectionHandlers } from "./projection";
import { discoveryMarketSchemaMigrations } from "./schema";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Discovery market listing json column DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const snapshot = { productId: "cat_one::raw", weightOunces: 1 };
const gradedCard = { gradingCompany: "PSA", grade: "10", certificationNumber: null };
const backfill = discoveryMarketSchemaMigrations.find(
  (migration) => migration.migrationId === "20261217_discovery_market_listing_json_objects",
)!;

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
    await pool.query(
      `INSERT INTO discovery_market_product_measures (catalog_item_id, product_id, measure_snapshot, updated_at)
       VALUES ('cat_one', 'cat_one::raw', $1::jsonb, now())`,
      [JSON.stringify(snapshot)],
    );

    await created("lst_payload", { productMeasureSnapshot: snapshot, gradedCard });
    await created("lst_stored", { gradedCard: null });
    await pool.query("DELETE FROM discovery_market_product_measures");
    await created("lst_missing", {});

    expect(await stored()).toEqual({
      lst_missing: { snapshot_type: null, product_measure_snapshot: null, graded_type: null, graded_card: null },
      lst_payload: {
        snapshot_type: "object",
        product_measure_snapshot: snapshot,
        graded_type: "object",
        graded_card: gradedCard,
      },
      lst_stored: { snapshot_type: "object", product_measure_snapshot: snapshot, graded_type: null, graded_card: null },
    });
  });

  it("converts JSON text and JSON null left by earlier writes, idempotently", async () => {
    await pool.query(
      `INSERT INTO discovery_market_listings
         (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
          item_title, price_amount, price_currency_code, listing_stream_version, quantity_cap, status,
          product_measure_snapshot, graded_card)
       VALUES
         ('lst_text', 'l-text', 'p', 'acc_seller', 'inv_1', 'cat_one', 'cat_one::raw', 'Item', '1.00', 'USD', 1, 1, 'active',
          to_jsonb($1::text), 'null'::jsonb),
         ('lst_null', 'l-null', 'p', 'acc_seller', 'inv_2', 'cat_one', 'cat_one::raw', 'Item', '1.00', 'USD', 1, 1, 'active',
          'null'::jsonb, $2::jsonb),
         ('lst_malformed', 'l-malformed', 'p', 'acc_seller', 'inv_3', 'cat_one', 'cat_one::raw', 'Item', '1.00', 'USD', 1, 1, 'active',
          to_jsonb('{'::text), NULL),
         ('lst_array_text', 'l-array', 'p', 'acc_seller', 'inv_4', 'cat_one', 'cat_one::raw', 'Item', '1.00', 'USD', 1, 1, 'active',
          to_jsonb('[1]'::text), NULL),
         ('lst_object', 'l-object', 'p', 'acc_seller', 'inv_5', 'cat_one', 'cat_one::raw', 'Item', '1.00', 'USD', 1, 1, 'active',
          $1::jsonb, $2::jsonb),
         ('lst_absent', 'l-absent', 'p', 'acc_seller', 'inv_6', 'cat_one', 'cat_one::raw', 'Item', '1.00', 'USD', 1, 1, 'active',
          NULL, NULL)`,
      [JSON.stringify(snapshot), JSON.stringify(gradedCard)],
    );

    for (let run = 0; run < 2; run += 1) {
      for (const statement of backfill.statements) await pool.query(statement);
      expect(await stored()).toEqual({
        lst_absent: { snapshot_type: null, product_measure_snapshot: null, graded_type: null, graded_card: null },
        lst_array_text: { snapshot_type: null, product_measure_snapshot: null, graded_type: null, graded_card: null },
        lst_malformed: { snapshot_type: null, product_measure_snapshot: null, graded_type: null, graded_card: null },
        lst_null: {
          snapshot_type: null,
          product_measure_snapshot: null,
          graded_type: "object",
          graded_card: gradedCard,
        },
        lst_object: {
          snapshot_type: "object",
          product_measure_snapshot: snapshot,
          graded_type: "object",
          graded_card: gradedCard,
        },
        lst_text: { snapshot_type: "object", product_measure_snapshot: snapshot, graded_type: null, graded_card: null },
      });
    }
  });
});
