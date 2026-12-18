import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  readRealtimePatches,
  realtimeOutboxSchemaSql,
  type RealtimeCursor,
} from "@chase-sets/platform-runtime/realtime";
import { module as discoveryModule } from "../index";
import {
  buildDiscoveryListingPhotoProjectionHandlers,
  LISTING_PHOTO_NOTIFICATION_WINDOW_MS,
} from "../support/market-support/listing-photo-invalidation";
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

  function listingEvent(
    type: string,
    listingId: string,
    globalPosition: string,
    data: Record<string, unknown>,
    recordedAt: string,
  ) {
    return buildTransportEvent(type, data, {
      id: `evt_${type}_${listingId}_${globalPosition}`,
      streamId: `marketplace.listing-${listingId}`,
      streamVersion: 3,
      globalPosition,
      timing: { occurredAt: recordedAt, recordedAt },
    });
  }

  async function photosChanged(
    listingId: string,
    globalPosition: string,
    options: { recordedAt?: string; hasSourceProjectionApplied?: (projectionKey: string) => Promise<boolean> } = {},
  ) {
    const handlers = buildDiscoveryListingPhotoProjectionHandlers(pool);
    await handlers["marketplace.listing.photos-added"]!(
      listingEvent(
        "marketplace.listing.photos-added",
        listingId,
        globalPosition,
        { evidence: [] },
        options.recordedAt ?? new Date().toISOString(),
      ),
      { db: pool, hasSourceProjectionApplied: options.hasSourceProjectionApplied ?? (async () => true) },
    );
  }

  async function read(topics: readonly string[], cursor: RealtimeCursor = {}) {
    const result = await readRealtimePatches([store()], topics, cursor);
    return {
      cursor: result.cursor,
      patches: result.messages.map((message) => ({ topics: message.payload.topics, changes: message.payload.changes })),
    };
  }

  async function outboxRows() {
    const result = await pool.query<{ projection_name: string; patch_key: string; source_global_position: string }>(
      `SELECT projection_name, patch_key, source_global_position::text AS source_global_position
         FROM realtime_projection_outbox
        ORDER BY projection_name, patch_key, source_global_position`,
    );
    return result.rows;
  }

  async function decisions() {
    const result = await pool.query<{ event_id: string; listing_id: string; notified: boolean }>(
      `SELECT event_id, listing_id, notified FROM discovery_listing_photo_notification_decisions ORDER BY event_id`,
    );
    return result.rows;
  }

  async function discoveryRows() {
    const result = await pool.query<{ listing_id: string; updated_at: string; listing_stream_version: number }>(
      `SELECT listing_id, updated_at::text, listing_stream_version FROM discovery_market_listings ORDER BY listing_id`,
    );
    return result.rows;
  }

  it("tells buyers on the listing and item pages once, and a replay inside the window adds no row", async () => {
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
    expect(await outboxRows()).toEqual([
      {
        projection_name: "discovery-listing-photo-projection",
        patch_key: "listing-photos:lst_live",
        source_global_position: "40",
      },
    ]);

    await photosChanged("lst_live", "40");
    expect(await outboxRows()).toHaveLength(1);
    expect((await read(["listing:lst_live", "item:cat_one"], first.cursor)).patches).toEqual([]);

    await photosChanged("lst_live", "41");
    expect(await outboxRows()).toHaveLength(2);
    expect((await read(["listing:lst_live"], first.cursor)).patches).toHaveLength(1);
    expect(await discoveryRows()).toEqual(rowsBefore);
  });

  it("inserts no row when a replay after publication meets a fact decided while the Listing was hidden", async () => {
    const recordedAt = new Date().toISOString();
    await photosChanged("lst_paused", "40", { recordedAt });
    expect(await outboxRows()).toEqual([]);
    expect(await decisions()).toEqual([
      { event_id: "evt_marketplace.listing.photos-added_lst_paused_40", listing_id: "lst_paused", notified: false },
    ]);

    await pool.query(`UPDATE discovery_market_listings SET status = 'active' WHERE listing_id = 'lst_paused'`);
    const hasSourceProjectionApplied = vi.fn(async () => true);
    await photosChanged("lst_paused", "40", { recordedAt, hasSourceProjectionApplied });

    expect(await outboxRows()).toEqual([]);
    expect(hasSourceProjectionApplied).not.toHaveBeenCalled();
  });

  it("inserts nothing on a rebuild's replay of a fact it already notified", async () => {
    const recordedAt = new Date().toISOString();
    await photosChanged("lst_live", "40", { recordedAt });
    const [before] = await outboxRows();

    await photosChanged("lst_live", "40", { recordedAt });

    expect(await outboxRows()).toEqual([before]);
    expect(await decisions()).toEqual([
      { event_id: "evt_marketplace.listing.photos-added_lst_live_40", listing_id: "lst_live", notified: true },
    ]);
  });

  it("waits for Marketplace before deciding a hidden Listing, recording nothing meanwhile", async () => {
    const waiting = photosChanged("lst_paused", "40", { hasSourceProjectionApplied: async () => false });

    await expect(waiting).rejects.toSatisfy(isTransientProjectionError);
    expect(await decisions()).toEqual([]);
    expect(await outboxRows()).toEqual([]);
  });

  it("inserts no row when the window passes while Marketplace is being checked", async () => {
    await photosChanged("lst_live", "40", {
      recordedAt: new Date(Date.now() - LISTING_PHOTO_NOTIFICATION_WINDOW_MS + 100).toISOString(),
      hasSourceProjectionApplied: async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return true;
      },
    });

    expect(await outboxRows()).toEqual([]);
    expect(await decisions()).toEqual([]);
  });

  it("keeps a commercial listing patch and a photo patch recorded at the same source position", async () => {
    const recordedAt = new Date().toISOString();
    const market = buildDiscoveryMarketProjectionHandlers(pool);
    await market["marketplace.listing.price-updated"]!(
      listingEvent(
        "marketplace.listing.price-updated",
        "lst_live",
        "40",
        { priceAmount: "12.00", priceCurrencyCode: "USD" },
        recordedAt,
      ),
      { db: pool },
    );
    await photosChanged("lst_live", "40", { recordedAt });

    expect(await outboxRows()).toEqual([
      {
        projection_name: "discovery-listing-photo-projection",
        patch_key: "listing-photos:lst_live",
        source_global_position: "40",
      },
      { projection_name: "discovery-market-projection", patch_key: "listing:lst_live", source_global_position: "40" },
    ]);
    const entities = (await read(["listing:lst_live"])).patches.flatMap((patch) =>
      patch.changes.map((change) => change.entity),
    );
    expect(entities).toContain("discovery.listingPhotos");
    expect(entities).toContain("discovery.publicListingDetail");
  });

  it("inserts no row and does not wait on Marketplace for a fact older than the window", async () => {
    // A rebuild, a recovery, a blocked-stream retry and this subscription's first pass over
    // history all hand the handler facts recorded long ago.
    const hasSourceProjectionApplied = vi.fn(async () => false);
    for (const [position, ageMs] of [
      ["40", LISTING_PHOTO_NOTIFICATION_WINDOW_MS],
      ["41", LISTING_PHOTO_NOTIFICATION_WINDOW_MS + 60_000],
      ["42", 30 * 24 * 60 * 60_000],
    ] as const) {
      await photosChanged("lst_live", position, {
        recordedAt: new Date(Date.now() - ageMs).toISOString(),
        hasSourceProjectionApplied,
      });
    }

    expect(hasSourceProjectionApplied).not.toHaveBeenCalled();
    expect(await outboxRows()).toEqual([]);
  });

  it("waits until Marketplace has applied the fact, writing nothing meanwhile", async () => {
    const waiting = photosChanged("lst_live", "40", { hasSourceProjectionApplied: async () => false });

    await expect(waiting).rejects.toSatisfy(isTransientProjectionError);
    expect(await outboxRows()).toEqual([]);

    await photosChanged("lst_live", "40");
    expect(await outboxRows()).toHaveLength(1);
  });

  it("tells only the listing page about an away seller's Listing, which the item page does not show", async () => {
    await photosChanged("lst_away", "40");

    expect((await read(["item:cat_one"])).patches).toEqual([]);
    expect((await read(["listing:lst_away"])).patches).toEqual([
      expect.objectContaining({ topics: ["listing:lst_away"] }),
    ]);
  });

  it.each(["lst_paused", "lst_empty", "lst_closed", "lst_missing"])("inserts no row for %s", async (listingId) => {
    await photosChanged(listingId, "40");

    expect(await outboxRows()).toEqual([]);
  });
});
