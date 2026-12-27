import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase, createSubscriptionRunner } from "@chase-sets/bounded-context-runtime";
import { buildEventSubscriptionsFromManifest } from "@chase-sets/bounded-context-module";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import marketplaceManifest from "../../../../context.json" with { type: "json" };
import { module as marketplaceModule } from "../../../../index";
import { getSellerListing, listSellerListings } from "../../read-model/queries";
import { buildMarketplaceCatalogPictureProjectionHandlers } from "./catalog-picture";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_operator" as never },
};
const card = {
  url: "https://catalog.test/one.webp",
  srcset: "https://catalog.test/one.webp 224w, https://catalog.test/two.webp 448w",
  width: 224,
  height: 314,
};
const cardAssets = {
  productAssetSets: [
    {
      variants: [
        { role: "search-card", publicUrl: "https://catalog.test/one.webp", width: 224, height: 314, density: 1 },
        { role: "search-card", publicUrl: "https://catalog.test/two.webp", width: 448, height: 628, density: 2 },
      ],
    },
  ],
};

describeDb("Marketplace's catalog pictures from Catalog's stored events", () => {
  let pools: Readonly<Record<"catalog" | "marketplace", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      ["catalog", "marketplace"],
      "marketplace_catalog_picture",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    // Catalog's side is only an event store here, which every context's bootstrap creates.
    await bootstrapContextDatabase(marketplaceModule, pools.catalog);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  function pictureRunner() {
    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "marketplace",
      manifest: {
        ...marketplaceManifest,
        eventSubscriptions: marketplaceManifest.eventSubscriptions.filter(
          (declared) => declared.projectionName === "marketplace-catalog-picture-projection",
        ),
      } as unknown as Parameters<typeof buildEventSubscriptionsFromManifest>[0]["manifest"],
      handlers: {
        "catalog.marketplace-catalog-picture-projection": () =>
          buildMarketplaceCatalogPictureProjectionHandlers(pools.marketplace),
      },
    });
    return createSubscriptionRunner("marketplace", pools.marketplace, pools.catalog, subscription!);
  }

  async function record(catalogItemId: string, ...events: readonly (readonly [string, JsonObject])[]) {
    const store = createPostgresEventStore({ pool: pools.catalog });
    const streamId = `catalog.item-${catalogItemId}`;
    await store.appendToStream({
      streamId,
      expectedVersion: (await store.readStream({ streamId })).length,
      context,
      events: events.map(([type, payload]) => ({ eventType: `catalog.catalog-item.${type}`, payload })),
    });
  }

  async function drain(runner: ReturnType<typeof pictureRunner>) {
    while ((await runner.runOnce()).processed > 0) {
      // Every stored event.
    }
    expect(await runner.refreshStatus()).toMatchObject({ blockedStreamCount: 0, poisonEventCount: 0, lastError: null });
  }

  async function list(limit: number, offset = 0) {
    const page = await listSellerListings(pools.marketplace, { accountId: "acc_seller", limit, offset });
    return page.items.map((row) => [row.listing_id, row.catalog_picture?.url ?? null]);
  }

  it("fills a seller's listings in as they arrive and never drops or reorders a row without one", async () => {
    await pools.marketplace.query(
      `INSERT INTO marketplace_listing_pages
         (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, quantity_cap, updated_at)
       SELECT 'lst_' || item, 'acc_seller', 'inv_' || item, 'cat_' || item, 'cat_' || item || '::', 1, 1,
              '2026-01-01'::timestamptz - age * interval '1 day'
       FROM unnest(ARRAY['card', 'photo', 'none', 'again']) WITH ORDINALITY AS listed(item, age)`,
    );
    await pools.marketplace.query(
      "UPDATE marketplace_listing_pages SET catalog_catalog_item_id = 'cat_card' WHERE listing_id = 'lst_again'",
    );
    const bare = [
      ["lst_card", null],
      ["lst_photo", null],
      ["lst_none", null],
      ["lst_again", null],
    ];
    expect(await list(10)).toEqual(bare);

    await record(
      "cat_card",
      ["image-urls-set", { imageUrls: ["https://catalog.test/scan.jpg"] }],
      ["product-asset-sets-set", cardAssets],
    );
    await record("cat_photo", ["image-urls-set", { imageUrls: ["https://catalog.test/photo.jpg"] }]);
    const runner = pictureRunner();
    await drain(runner);

    expect(await list(10)).toEqual([
      ["lst_card", card.url],
      ["lst_photo", "https://catalog.test/photo.jpg"],
      ["lst_none", null],
      ["lst_again", card.url],
    ]);
    expect(await list(2, 1)).toEqual([
      ["lst_photo", "https://catalog.test/photo.jpg"],
      ["lst_none", null],
    ]);
    expect((await getSellerListing(pools.marketplace, "lst_card", "acc_seller"))?.catalog_picture).toEqual(card);
    expect((await getSellerListing(pools.marketplace, "lst_none", "acc_seller"))?.catalog_picture).toBeNull();

    // Without its renditions the item still has the picture recorded before them.
    await record("cat_card", ["product-asset-sets-set", { productAssetSets: [] }]);
    await drain(runner);
    expect((await getSellerListing(pools.marketplace, "lst_card", "acc_seller"))?.catalog_picture).toEqual({
      url: "https://catalog.test/scan.jpg",
      srcset: null,
      width: null,
      height: null,
    });
  });

  it("replays a long history a bounded step at a time and reads none of Catalog's other events", async () => {
    const items = Array.from({ length: 120 }, (_, index) => `cat_${index}`);
    for (const item of items) {
      await record(
        item,
        ["renamed", { title: item }],
        ["image-urls-set", { imageUrls: [`https://catalog.test/${item}.jpg`] }],
      );
    }
    const runner = pictureRunner();

    const steps: number[] = [];
    for (let step = await runner.runOnce(); step.processed > 0; step = await runner.runOnce())
      steps.push(step.processed);

    expect(steps).toEqual([100, 20]);
    const stored = await pools.marketplace.query<{ count: string }>(
      "SELECT count(*) AS count FROM marketplace_catalog_item_pictures WHERE picture IS NOT NULL",
    );
    expect(stored.rows[0]?.count).toBe("120");
  });
});
