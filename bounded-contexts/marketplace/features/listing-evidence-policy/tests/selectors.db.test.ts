import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as marketplaceModule } from "../../../index";
import { createListingEvidencePolicyRuntime, type ListingEvidencePolicySelectorSearch } from "../api/runtime";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("What a Listing Evidence Policy rule can name", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["marketplace"], "listing_evidence_selectors");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    // 60 cards, 50 of them of one set, each but the last five in stock once or more.
    await pools.marketplace.query(
      `INSERT INTO marketplace_catalog_items (catalog_item_id, title, subtitle, status)
       SELECT 'cat_' || n, 'Electrode ' || lpad(n::text, 2, '0'),
         CASE WHEN n <= 50 THEN 'Jungle #' ELSE 'Fossil #' END || n, 'active'
       FROM generate_series(1, 60) AS n`,
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       SELECT 'inv_' || n || '_' || place, 'acc_seller', 'cat_' || n, 'cat_' || n || '::', 'loc_' || place, 1
       FROM generate_series(1, 55) AS n, generate_series(1, 2) AS place`,
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const load = (asked?: ListingEvidencePolicySelectorSearch) =>
    createListingEvidencePolicyRuntime({ db: pools.marketplace, policies: {} as never }).loadSelectorCatalog(asked);

  it("lists the first 50 cards and products and says that there are more", async () => {
    const all = await load();

    expect([all.catalogItems.length, all.hasMoreCatalogItems]).toEqual([50, true]);
    expect([all.products.length, all.hasMoreProducts]).toEqual([50, true]);
    expect(all.catalogItems[0]).toEqual({ id: "cat_1", label: "Electrode 01, Jungle #1" });
    expect(all.products[49]).toEqual({ id: "cat_50::", label: "Electrode 50, Jungle #50" });
  });

  it("finds both by words of the title, the set and the number, in any order", async () => {
    const jungle = await load({ search: " jungle  ELECTRODE " });
    expect([jungle.catalogItems.length, jungle.hasMoreCatalogItems, jungle.hasMoreProducts]).toEqual([
      50,
      false,
      false,
    ]);

    const one = await load({ search: "#52 fossil" });
    expect(one.catalogItems).toEqual([{ id: "cat_52", label: "Electrode 52, Fossil #52" }]);
    expect(one.products).toEqual([{ id: "cat_52::", label: "Electrode 52, Fossil #52" }]);

    const none = await load({ search: "jungle #5%" });
    expect([none.catalogItems, none.products]).toEqual([[], []]);
  });

  it("tells those named by their ids besides, each once", async () => {
    const asked = await load({
      search: "#1 01",
      catalogItemIds: ["cat_60", "cat_1", "cat_gone"],
      productIds: ["cat_55::", "cat_60::"],
    });

    expect(asked.catalogItems.map(({ id }) => id)).toEqual(["cat_1", "cat_60"]);
    expect(asked.products.map(({ id }) => id)).toEqual(["cat_1::", "cat_55::"]);
    expect([asked.hasMoreCatalogItems, asked.hasMoreProducts]).toEqual([false, false]);
  });

  it("tells a product's options, and one whose card is not known by its id", async () => {
    await pools.marketplace.query(
      `INSERT INTO marketplace_catalog_dimension_options (option_id, dimension_id, code, label)
       VALUES ('opt_mint', 'dim_condition', 'mint', 'Mint'), ('opt_first', 'dim_edition', 'first', NULL)`,
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_items
         (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, storage_location_id, total_quantity)
       SELECT 'inv_' || card, 'acc_seller', card, card || '::options',
         '[{"dimensionId":"dim_edition","optionId":"opt_first"},{"dimensionId":"dim_condition","optionId":"opt_mint"}]',
         'loc_1', 1
       FROM unnest(ARRAY['cat_60', 'cat_gone']) AS card`,
    );

    const { products } = await load({ search: "#60", productIds: ["cat_gone::options"] });

    expect(products).toEqual([
      { id: "cat_60::options", label: "Electrode 60, Fossil #60, first, Mint" },
      { id: "cat_gone::options", label: "cat_gone::options, first, Mint" },
    ]);
  });
});
