import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { MarketplaceApiEnv } from "../../../api";
import { module as marketplaceModule } from "../../../index";
import { createMarketplaceServices } from "../../../support/runtime-support/services";
import { createPublicListingRoutes } from "../api/route";
import { buildMarketplaceAccountProjectionHandlers } from "../integrations/supply/supply-projection";
import { readSellerListingPhotos } from "../read-model/channel-photos";
import { getMarketSummaryForItem, listItemListings, listSellerListings } from "../read-model/queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const productId = "cat_public::";

describeDb("what anyone may read of a product's Listings", () => {
  let snapshots: MultiContextTestSnapshots<"marketplace"> | undefined;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "marketplace_public_listing_reads", {
      marketplace: (db: PgTransactionalPool) => bootstrapContextDatabase(marketplaceModule, db),
    });
  });
  beforeEach(async () => {
    pool = (await snapshots!.restore()).marketplace;
  });
  afterAll(async () => snapshots?.close());

  /** An active Listing of seller `acc_<name>`, with `stock` units on the shelf. */
  async function list(name: string, price: string, stock = 1, { account = true }: { account?: boolean } = {}) {
    if (account)
      await pool.query(
        "INSERT INTO marketplace_account_pages (account_id, display_name, status) VALUES ($1, $2, 'active')",
        [`acc_${name}`, name],
      );
    await pool.query(
      `INSERT INTO marketplace_supply_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       VALUES ($1, $2, 'cat_public', $3, 'loc_public', $4)`,
      [`inv_${name}`, `acc_${name}`, productId, stock],
    );
    await pool.query(
      `INSERT INTO marketplace_listing_pages
         (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
          price_currency_code, listing_stream_version, quantity_cap, status)
       VALUES ($1, $2, $3, 'cat_public', $4, $5, 'USD', 1, 5, 'active')`,
      [`lst_${name}`, `acc_${name}`, `inv_${name}`, productId, price],
    );
  }

  async function accountIs(status: "suspended" | "reactivated" | "closed", name: string, streamVersion: number) {
    const type = `identity.account.${status}` as const;
    await buildMarketplaceAccountProjectionHandlers(pool)[type]!(
      buildTransportEvent(type, {}, { streamId: `identity.account-acc_${name}`, streamVersion }),
    );
  }

  const listed = async () => (await listItemListings(pool, productId)).map((row) => row.listing_id);
  const summary = () => getMarketSummaryForItem(pool, productId);

  it("leaves out a suspended or closed seller, and brings a reactivated one back", async () => {
    await list("cheap", "2.00", 3);
    await list("other", "9.50", 1);
    expect(await listed()).toEqual(["lst_cheap", "lst_other"]);

    for (const [status, version] of [
      ["suspended", 2],
      ["closed", 4],
    ] as const) {
      await accountIs(status, "cheap", version);
      expect(await listed()).toEqual(["lst_other"]);
      expect(await listItemListings(pool, productId, { listingId: "lst_cheap" })).toEqual([]);
      expect(await summary()).toEqual({
        lowest_price_amount: "9.50",
        lowest_price_currency_code: "USD",
        active_listing_count: 1,
        total_visible_quantity: 1,
      });
      if (status === "closed") break;
      await accountIs("reactivated", "cheap", version + 1);
      expect(await listed()).toEqual(["lst_cheap", "lst_other"]);
      expect(await summary()).toMatchObject({ lowest_price_amount: "2.00", active_listing_count: 2 });
    }
  });

  it("offers nothing of a seller whose account is not known", async () => {
    await list("unknown", "2.00", 1, { account: false });
    expect(await listed()).toEqual([]);
    expect(await summary()).toMatchObject({ lowest_price_amount: null, active_listing_count: 0 });
  });

  it("counts and prices only what the list offers, without sold-out or held stock", async () => {
    await list("sold_out", "1.00", 0);
    await list("held", "2.00", 1);
    await list("offered", "9.50", 2);
    await pool.query(`INSERT INTO marketplace_supply_holds (hold_id, account_id, item_id, quantity, status)
      VALUES ('hold_public', 'acc_held', 'inv_held', 1, 'active')`);

    expect(await listed()).toEqual(["lst_offered"]);
    expect(await summary()).toEqual({
      lowest_price_amount: "9.50",
      lowest_price_currency_code: "USD",
      active_listing_count: 1,
      total_visible_quantity: 2,
    });
  });

  it("says how many Listings there are when they do not fit in one answer", async () => {
    for (let n = 1; n <= 52; n++) await list(`page_${n}`, `${n}.00`);
    const { listings } = createMarketplaceServices(pool);
    const app = new Hono<MarketplaceApiEnv>().route("/", createPublicListingRoutes(listings));
    const read = async (query = "") => (await app.request(`/products/${productId}/listings${query}`)).json();

    expect(await read()).toMatchObject({ count: 50, total: 52 });
    expect(await read("?listingId=lst_page_52")).toMatchObject({ count: 1, total: 1 });
  });

  it("leaves out one photo it cannot read and keeps every Listing", async () => {
    await list("photos", "2.00");
    await list("other", "3.00");
    const photo = {
      photoId: "lpho_1",
      sortOrder: 0,
      uploadedAt: "2026-10-28T12:00:00.000Z",
      assetSet: {
        kind: "listing-photo",
        sourceHash: "a".repeat(64),
        variants: [
          {
            role: "catalog-detail",
            storageKey: "marketplace/listings/lst_photos/lpho_1/catalog-detail-480w-1x-abc-trim-alpha-v1-def.webp",
            width: 480,
            height: 670,
            density: 1,
          },
        ],
      },
    };
    await pool.query("UPDATE marketplace_listing_pages SET evidence = $1 WHERE listing_id = 'lst_photos'", [
      JSON.stringify([null, "photo", { photoId: "lpho_2", sortOrder: 1 }, photo]),
    ]);
    const photoDelivery = { baseUrl: "https://assets.test", allowLocal: false };

    const rows = await listItemListings(pool, productId, { photoDelivery });
    expect(rows.map((row) => [row.listing_id, row.public_gallery.map((image) => image.photoId)])).toEqual([
      ["lst_photos", ["lpho_1"]],
      ["lst_other", []],
    ]);
    const { items } = await listSellerListings(pool, { accountId: "acc_photos", photoDelivery });
    expect(items.map((row) => row.evidence.map((entry) => entry.photoId))).toEqual([["lpho_1"]]);
    expect([...(await readSellerListingPhotos(pool, photoDelivery, "acc_photos")).keys()]).toEqual(["lst_photos"]);

    // One of a photo's own pictures costs only that picture.
    const { variants } = photo.assetSet;
    await pool.query("UPDATE marketplace_listing_pages SET evidence = $1 WHERE listing_id = 'lst_photos'", [
      JSON.stringify([
        { ...photo, assetSet: { ...photo.assetSet, variants: [null, "picture", 1, [], ...variants] } },
        { ...photo, photoId: "lpho_3", sortOrder: 1, assetSet: { ...photo.assetSet, variants: [null] } },
      ]),
    ]);
    const [withPhotos, other] = await listItemListings(pool, productId, { photoDelivery });
    expect(other?.listing_id).toBe("lst_other");
    expect(withPhotos?.public_gallery.map(({ photoId, assets }) => [photoId, assets.length])).toEqual([["lpho_1", 1]]);
    const [seller] = (await listSellerListings(pool, { accountId: "acc_photos", photoDelivery })).items;
    expect(seller?.evidence.map(({ photoId, assetSet }) => [photoId, assetSet.variants.length])).toEqual([
      ["lpho_1", 1],
      ["lpho_3", 0],
    ]);
    expect((await readSellerListingPhotos(pool, photoDelivery, "acc_photos")).get("lst_photos")).toHaveLength(1);
  });
});
