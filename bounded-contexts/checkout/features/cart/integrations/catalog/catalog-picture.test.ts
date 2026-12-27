import { describe, expect, it } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildCheckoutCatalogPictureProjectionHandlers } from "./catalog-picture";

/** Runs one Catalog event and returns the columns its handler wrote, by name. */
async function project(type: string, data: Readonly<Record<string, unknown>>) {
  const written: Record<string, unknown>[] = [];
  const db = {
    query: async (sql: string, values: readonly unknown[] = []) => {
      const columns = /checkout_catalog_item_pictures \(([^)]+)\)/
        .exec(sql)![1]!
        .split(",")
        .map((name) => name.trim());
      written.push(Object.fromEntries(columns.map((name, index) => [name, values[index]])));
      return { rows: [], rowCount: 1 };
    },
  } as unknown as PgQueryable;
  await buildCheckoutCatalogPictureProjectionHandlers(db)[type]!(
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
const NO_FALLBACK = {
  catalog_item_id: "cat_1",
  fallback_url: null,
  fallback_alt: null,
  fallback_srcset: null,
  fallback_permanent: false,
};

describe("checkout catalog picture projection", () => {
  it("shows the single-density thumbnail and offers every thumbnail width", async () => {
    const productAssetSets = [
      { variants: [{ role: "detail", publicUrl: "https://catalog.test/detail.webp", width: 640, density: 1 }] },
      {
        variants: [
          { role: "thumbnail", publicUrl: "https://catalog.test/two.webp", width: 320, density: 2 },
          { role: "detail", publicUrl: "https://catalog.test/detail.webp", width: 640, density: 1 },
          { role: "thumbnail", publicUrl: "https://catalog.test/one.webp", width: 160, density: 1 },
        ],
      },
    ];

    await expect(project(ASSETS, { productAssetSets })).resolves.toEqual([
      {
        catalog_item_id: "cat_1",
        asset_url: "https://catalog.test/one.webp",
        asset_srcset: "https://catalog.test/one.webp 160w, https://catalog.test/two.webp 320w",
      },
    ]);
  });

  it.each([[[]], [null], ["odd"], [[{ variants: null }, null]], [[{ variants: [{ role: "thumbnail" }] }]]])(
    "clears the asset when the sets are %j",
    async (productAssetSets) => {
      await expect(project(ASSETS, { productAssetSets })).resolves.toEqual([
        { catalog_item_id: "cat_1", asset_url: null, asset_srcset: null },
      ]);
    },
  );

  it("keeps the item's first picture and clears it when the item has none", async () => {
    await expect(
      project(IMAGES, { imageUrls: ["https://catalog.test/first.jpg", "https://catalog.test/second.jpg"] }),
    ).resolves.toEqual([{ catalog_item_id: "cat_1", first_image_url: "https://catalog.test/first.jpg" }]);
    await expect(project(IMAGES, { imageUrls: [] })).resolves.toEqual([
      { catalog_item_id: "cat_1", first_image_url: null },
    ]);
  });

  it.each([
    ["permanent", true],
    ["loading-only", false],
  ])("records a %s fallback", async (usage, permanent) => {
    const imageFallback = {
      url: "https://catalog.test/back.webp",
      alt: "Card back",
      usage,
      variants: {
        thumbnail: { oneX: "https://catalog.test/back-1.webp", twoX: "https://catalog.test/back-2.webp" },
      },
    };

    await expect(project(FALLBACK, { imageFallback })).resolves.toEqual([
      {
        catalog_item_id: "cat_1",
        fallback_url: "https://catalog.test/back.webp",
        fallback_alt: "Card back",
        fallback_srcset: "https://catalog.test/back-1.webp 1x, https://catalog.test/back-2.webp 2x",
        fallback_permanent: permanent,
      },
    ]);
  });

  it("clears the fallback", async () => {
    await expect(project(CLEARED, {})).resolves.toEqual([NO_FALLBACK]);
    await expect(project(FALLBACK, { imageFallback: { usage: "permanent" } })).resolves.toEqual([NO_FALLBACK]);
  });
});
