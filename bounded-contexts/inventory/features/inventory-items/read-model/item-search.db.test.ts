import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "../../../index";
import { findCertifiedSlabs } from "./certified-slabs";
import { getInventoryItem, listInventoryItems } from "./queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for inventory item search DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("searching an account's inventory items", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "item_search");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await pools.inventory.query(`INSERT INTO inventory_storage_locations
      (storage_location_id, account_id, name, ship_from_code) VALUES
      ('loc_1', 'acc_seller', 'Shelf', 'S1'), ('loc_2', 'acc_other', 'Shelf', 'S1')`);
    await pools.inventory.query(`INSERT INTO inventory_catalog_items
      (catalog_item_id, title, subtitle, card_number, card_variant, status) VALUES
      ('cat_charizard', 'Charizard', 'Base Set 4/102 Holo Rare', '4', NULL, 'active'),
      ('cat_pikachu', 'Pikachu', 'Pokémon Jungle 60/64 Common', '60', 'Reverse Holofoil', 'active'),
      ('cat_marks', '100% Foil_Pack', NULL, NULL, NULL, 'active')`);
    await pools.inventory.query(`INSERT INTO inventory_items
      (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, storage_location_id,
       total_quantity, updated_at) VALUES
      ('inv_nm', 'acc_seller', 'cat_charizard', 'p1', '[{"dimensionId":"condition","optionId":"nm"}]', 'loc_1', 1, '2026-12-05Z'),
      ('inv_lp', 'acc_seller', 'cat_charizard', 'p2', '[{"dimensionId":"condition","optionId":"lp"}]', 'loc_1', 1, '2026-12-04Z'),
      ('inv_pikachu', 'acc_seller', 'cat_pikachu', 'p3', '[]', 'loc_1', 1, '2026-12-03Z'),
      ('inv_marks', 'acc_seller', 'cat_marks', 'p4', '[]', 'loc_1', 1, '2026-12-02Z'),
      ('inv_unnamed', 'acc_seller', 'cat_unknown', 'p5', '[]', 'loc_1', 1, '2026-12-01Z'),
      ('inv_other', 'acc_other', 'cat_charizard', 'p1', '[]', 'loc_2', 1, '2026-12-05Z')`);
    await pools.inventory.query(`INSERT INTO inventory_import_account_sku_mappings
      (mapping_id, account_id, seller_sku, normalized_seller_sku, catalog_item_id, selected_options, created_at, updated_at) VALUES
      ('map_1', 'acc_seller', 'BIN-7', 'bin-7', 'cat_charizard', '[{"dimensionId":"condition","optionId":"nm"}]', now(), now()),
      ('map_2', 'acc_other', 'THEIRS-9', 'theirs-9', 'cat_pikachu', '[]', now(), now())`);
  });

  const find = async (search?: string, page: Readonly<{ limit?: number; offset?: number }> = {}) => {
    const { items, total } = await listInventoryItems(pools.inventory, { accountId: "acc_seller", search, ...page });
    return { ids: items.map((item) => item.item_id), total };
  };

  it("finds items by title, set, number and the seller's own SKU, and only the account's", async () => {
    expect(await find("CHARI")).toEqual({ ids: ["inv_nm", "inv_lp"], total: 2 });
    expect(await find("jungle")).toEqual({ ids: ["inv_pikachu"], total: 1 });
    expect(await find("4/102")).toEqual({ ids: ["inv_nm", "inv_lp"], total: 2 });
    expect(await find("holo  charizard base")).toEqual({ ids: ["inv_nm", "inv_lp"], total: 2 });
    // The SKU is for one condition of the card, and a word beside it may come from the card's name.
    expect(await find("Bin-7")).toEqual({ ids: ["inv_nm"], total: 1 });
    expect(await find("bin-7 charizard")).toEqual({ ids: ["inv_nm"], total: 1 });
    expect(await find("theirs-9")).toEqual({ ids: [], total: 0 });
    expect(await find("charizard jungle")).toEqual({ ids: [], total: 0 });
    expect(await find("pikachu reverse")).toEqual({ ids: ["inv_pikachu"], total: 1 });
  });

  it("reads accented and plain spellings as the same word", async () => {
    for (const spelling of ["pokemon", "Pokémon", "POKÉMON", "Poke\u0301mon"]) {
      expect(await find(`${spelling} jungle`)).toEqual({ ids: ["inv_pikachu"], total: 1 });
    }
  });

  it("says which printing each card is, whichever game it is from, and none for a sealed product", async () => {
    await pools.inventory
      .query(`INSERT INTO inventory_catalog_items (catalog_item_id, title, blueprint_id, card_variant, status) VALUES
      ('cat_nonfoil', 'Acidic Slime', 'bpr_seed_magic_card_print', 'Nonfoil', 'active'),
      ('cat_foil', 'Acidic Slime', 'bpr_seed_magic_card_print', ' Foil ', 'active'),
      ('cat_plain', 'Acidic Slime', 'bpr_seed_magic_card_print', NULL, 'active'),
      ('cat_new_game', 'Slime of another game', 'bpr_another_game_card', 'Cold Foil', 'active'),
      ('cat_pack', 'Acidic Slime Pack', 'bpr_seed_magic_sealed_product', NULL, 'active')`);
    await pools.inventory.query(`INSERT INTO inventory_items
      (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
      SELECT 'inv_' || id, 'acc_seller', 'cat_' || id, id, 'loc_1', 1 FROM unnest(ARRAY['nonfoil', 'foil', 'plain', 'new_game', 'pack']) AS id`);
    const printings = {
      inv_nonfoil: "Nonfoil",
      inv_foil: "Foil",
      inv_plain: null,
      inv_new_game: "Cold Foil",
      inv_pack: null,
    };

    const { items } = await listInventoryItems(pools.inventory, { accountId: "acc_seller", search: "slime" });
    expect(Object.fromEntries(items.map((item) => [item.item_id, item.card_variant]))).toEqual(printings);
    for (const [itemId, printing] of Object.entries(printings)) {
      expect(await getInventoryItem(pools.inventory, itemId, "acc_seller"), itemId).toHaveProperty(
        "card_variant",
        printing,
      );
    }
  });

  it("reads LIKE's wildcards as the characters they are", async () => {
    expect(await find("%")).toEqual({ ids: ["inv_marks"], total: 1 });
    expect(await find("_")).toEqual({ ids: ["inv_marks"], total: 1 });
    expect(await find("\\")).toEqual({ ids: [], total: 0 });
  });

  it("counts every match on each page, one past the last included", async () => {
    expect(await find("charizard", { limit: 1 })).toEqual({ ids: ["inv_nm"], total: 2 });
    expect(await find("charizard", { limit: 1, offset: 1 })).toEqual({ ids: ["inv_lp"], total: 2 });
    expect(await find("charizard", { limit: 1, offset: 5 })).toEqual({ ids: [], total: 2 });
  });

  it("knows a slab in stock by its company and certification number, however the number is written", async () => {
    await pools.inventory.query(`UPDATE inventory_items SET graded_card = jsonb_build_object(
      'gradingCompany', 'PSA', 'grade', 'Mint 9', 'certificationNumber', CASE item_id WHEN 'inv_nm' THEN '148 00a' ELSE '777' END),
      total_quantity = CASE item_id WHEN 'inv_lp' THEN 0 ELSE 1 END WHERE item_id IN ('inv_nm', 'inv_lp')`);
    const has = async (certificationNumber: string, gradingCompany = "PSA", accountId = "acc_seller") =>
      (await findCertifiedSlabs(pools.inventory, { accountId, certificationNumbers: [certificationNumber] })).some(
        (slab) => slab.gradingCompany === gradingCompany,
      );
    for (const written of ["14800A", "#14800a", " 148 00 A "]) expect(await has(written), written).toBe(true);
    expect(await has("14800A", "CGC")).toBe(false);
    expect(await has("14800A", "PSA", "acc_other")).toBe(false);
    expect(await has("777"), "sold").toBe(false);
    expect(await has("N/A")).toBe(false);
  });

  it("lists everything without a search, items the catalog has not named included", async () => {
    const all = { ids: ["inv_nm", "inv_lp", "inv_pikachu", "inv_marks", "inv_unnamed"], total: 5 };
    expect(await find()).toEqual(all);
    expect(await find("  ")).toEqual(all);
  });
});
