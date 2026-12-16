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
import {
  readRealtimePatches,
  realtimeOutboxSchemaSql,
  type RealtimeCursor,
} from "@chase-sets/platform-runtime/realtime";
import { module as discoveryModule } from "../index";
import { buildDiscoveryMarketProjectionHandlers } from "../support/market-support/projection";
import { discoveryRealtimeManifest } from "../support/realtime-support/topics";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Discovery listing photo invalidation DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

describeDb("Discovery listing photo invalidation on Postgres", () => {
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "discovery_listing_photos");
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
      VALUES
        ('acc_seller', 'seller-one', 'Seller', 'active', 1, 'available'),
        ('acc_away', 'seller-away', 'Away', 'active', 1, 'unavailable'),
        ('acc_closed', 'seller-closed', 'Closed', 'closed', 1, 'available');
      INSERT INTO discovery_market_listings
        (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
         item_title, price_amount, price_currency_code, listing_stream_version, quantity_cap, supply_total_quantity,
         active_held_quantity, product_measure_snapshot, status)
      VALUES
        ('lst_live', 'listing-live', 'item-one', 'acc_seller', 'inv_live', 'cat_one', 'cat_one::', 'Item', '10.00', 'USD', 2, 4, 4, 0, '{}'::jsonb, 'active'),
        ('lst_away', 'listing-away', 'item-one', 'acc_away', 'inv_away', 'cat_one', 'cat_one::', 'Item', '10.00', 'USD', 2, 4, 4, 0, '{}'::jsonb, 'active'),
        ('lst_paused', 'listing-paused', 'item-one', 'acc_seller', 'inv_paused', 'cat_one', 'cat_one::', 'Item', '10.00', 'USD', 2, 4, 4, 0, '{}'::jsonb, 'paused'),
        ('lst_empty', 'listing-empty', 'item-one', 'acc_seller', 'inv_empty', 'cat_one', 'cat_one::', 'Item', '10.00', 'USD', 2, 4, 2, 2, '{}'::jsonb, 'active'),
        ('lst_closed', 'listing-closed', 'item-one', 'acc_closed', 'inv_closed', 'cat_one', 'cat_one::', 'Item', '10.00', 'USD', 2, 4, 4, 0, '{}'::jsonb, 'active');
    `);
  });
  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  const store = () => ({ ...discoveryRealtimeManifest, db: pool });

  async function photosChanged(listingId: string, globalPosition: string, recordedAt = new Date().toISOString()) {
    const handlers = buildDiscoveryMarketProjectionHandlers(pool);
    await handlers["marketplace.listing.photos-added"]!(
      buildTransportEvent(
        "marketplace.listing.photos-added",
        { evidence: [] },
        {
          id: `evt_${listingId}_${globalPosition}`,
          streamId: `marketplace.listing-${listingId}`,
          streamVersion: 3,
          globalPosition,
          timing: { occurredAt: recordedAt, recordedAt },
        },
      ),
      { db: pool, hasSourceProjectionApplied: async () => true },
    );
  }

  async function read(topics: readonly string[], cursor: RealtimeCursor = {}) {
    const result = await readRealtimePatches([store()], topics, cursor);
    return {
      cursor: result.cursor,
      patches: result.messages.map((message) => ({ topics: message.payload.topics, changes: message.payload.changes })),
    };
  }

  async function discoveryRows() {
    const result = await pool.query<{ listing_id: string; updated_at: string; listing_stream_version: number }>(
      `SELECT listing_id, updated_at::text, listing_stream_version FROM discovery_market_listings ORDER BY listing_id`,
    );
    return result.rows;
  }

  it("tells buyers on the listing and item pages once, and a replay of the same fact tells them nothing new", async () => {
    const rowsBefore = await discoveryRows();
    await photosChanged("lst_live", "40");

    const first = await read(["listing:lst_live", "item:cat_one"]);
    expect(first.patches).toEqual([
      {
        topics: ["item:cat_one", "listing:lst_live"],
        changes: [
          {
            op: "summary",
            entity: "discovery.listingPhotos",
            id: "lst_live",
            value: { listing_id: "lst_live", catalog_catalog_item_id: "cat_one" },
          },
        ],
      },
    ]);

    await photosChanged("lst_live", "40");
    expect((await read(["listing:lst_live", "item:cat_one"], first.cursor)).patches).toEqual([]);

    await photosChanged("lst_live", "41");
    expect((await read(["listing:lst_live"], first.cursor)).patches).toHaveLength(1);
    expect(await discoveryRows()).toEqual(rowsBefore);
  });

  it("never serves a rebuilt projection's patch for an old fact", async () => {
    await photosChanged("lst_live", "40", "2026-10-01T00:00:00.000Z");

    expect((await read(["listing:lst_live", "item:cat_one"])).patches).toEqual([]);
  });

  it("tells only the listing page about an away seller's Listing, which the item page does not show", async () => {
    await photosChanged("lst_away", "40");

    expect((await read(["item:cat_one"])).patches).toEqual([]);
    expect((await read(["listing:lst_away"])).patches).toEqual([
      expect.objectContaining({ topics: ["listing:lst_away"] }),
    ]);
  });

  it.each(["lst_paused", "lst_empty", "lst_closed", "lst_missing"])("emits nothing for %s", async (listingId) => {
    await photosChanged(listingId, "40");

    expect((await read([`listing:${listingId}`, "item:cat_one"])).patches).toEqual([]);
    const outbox = await pool.query(`SELECT 1 FROM realtime_projection_outbox`);
    expect(outbox.rows).toEqual([]);
  });
});
