import { describe, expect, it } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildMarketplaceCatalogPictureProjectionHandlers } from "./catalog-picture";

/** Runs one Catalog event and returns the column its handler wrote and the picture in it. */
async function project(type: string, data: Readonly<Record<string, unknown>>) {
  const written: Record<string, unknown>[] = [];
  const db = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      const column = /marketplace_catalog_item_pictures \(catalog_item_id, (\w+)\)/.exec(sql)![1]!;
      const picture = values[1];
      written.push({ item: values[0], column, picture: typeof picture === "string" ? JSON.parse(picture) : picture });
      return { rows: [], rowCount: 1 };
    },
  } as unknown as PgQueryable;
  await buildMarketplaceCatalogPictureProjectionHandlers(db)[type]!(
    buildTransportEvent(type, data, {
      id: "evt_1",
      streamId: "catalog.item-cat_1",
      tenantId: "tnt_1",
      audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
      timing: { occurredAt: "2026-05-09T00:00:00.000Z", recordedAt: "2026-05-09T00:00:00.000Z" },
    }),
  );
  return written;
}

const ASSETS = "catalog.catalog-item.product-asset-sets-set";
const IMAGES = "catalog.catalog-item.image-urls-set";
const FALLBACK = "catalog.catalog-item.image-fallback-set";
const CLEARED = "catalog.catalog-item.image-fallback-cleared";

describe("marketplace catalog picture projection", () => {
  it("keeps the single-density card rendition with its size and offers every card width", async () => {
    const productAssetSets = [
      { variants: [{ role: "thumbnail", publicUrl: "https://catalog.test/thumb.webp", width: 96, density: 1 }] },
      {
        variants: [
          { role: "search-card", publicUrl: "https://catalog.test/two.webp", width: 448, height: 628, density: 2 },
          { role: "thumbnail", publicUrl: "https://catalog.test/thumb.webp", width: 96, height: 134, density: 1 },
          { role: "search-card", publicUrl: "https://catalog.test/one.webp", width: 224, height: 314, density: 1 },
        ],
      },
    ];

    await expect(project(ASSETS, { productAssetSets })).resolves.toEqual([
      {
        item: "cat_1",
        column: "asset",
        picture: {
          url: "https://catalog.test/one.webp",
          srcset: "https://catalog.test/one.webp 224w, https://catalog.test/two.webp 448w",
          width: 224,
          height: 314,
        },
      },
    ]);
  });

  it.each([[[]], [null], ["odd"], [[{ variants: null }, null]], [[{ variants: [{ role: "search-card" }] }]]])(
    "clears the asset when the sets are %j",
    async (productAssetSets) => {
      await expect(project(ASSETS, { productAssetSets })).resolves.toEqual([
        { item: "cat_1", column: "asset", picture: null },
      ]);
    },
  );

  it("keeps the item's first picture and clears it when the item has none", async () => {
    await expect(
      project(IMAGES, { imageUrls: ["https://catalog.test/first.jpg", "https://catalog.test/second.jpg"] }),
    ).resolves.toEqual([
      {
        item: "cat_1",
        column: "first_image",
        picture: { url: "https://catalog.test/first.jpg", srcset: null, width: null, height: null },
      },
    ]);
    await expect(project(IMAGES, { imageUrls: [] })).resolves.toEqual([
      { item: "cat_1", column: "first_image", picture: null },
    ]);
  });

  it("keeps a permanent fallback with its card densities", async () => {
    const imageFallback = {
      url: "https://catalog.test/back.webp",
      alt: "Card back",
      usage: "permanent",
      variants: { card: { oneX: "https://catalog.test/back-1.webp", twoX: "https://catalog.test/back-2.webp" } },
    };

    await expect(project(FALLBACK, { imageFallback })).resolves.toEqual([
      {
        item: "cat_1",
        column: "fallback",
        picture: {
          url: "https://catalog.test/back.webp",
          srcset: "https://catalog.test/back-1.webp 1x, https://catalog.test/back-2.webp 2x",
          width: null,
          height: null,
        },
      },
    ]);
  });

  it("keeps no fallback that is only for loading, has no address or was cleared", async () => {
    const none = [{ item: "cat_1", column: "fallback", picture: null }];
    const loading = { url: "https://catalog.test/back.webp", usage: "loading-only" };
    await expect(project(FALLBACK, { imageFallback: loading })).resolves.toEqual(none);
    await expect(project(FALLBACK, { imageFallback: { usage: "permanent" } })).resolves.toEqual(none);
    await expect(project(CLEARED, {})).resolves.toEqual(none);
  });
});
