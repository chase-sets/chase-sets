import { randomUUID } from "node:crypto";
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
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "../../../index";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for stock intake DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_intake" as never;
const context: EventStoreContext = {
  tenantId: "tnt_intake" as never,
  audit: { performedByUserId: "usr_intake" as never, forAccountId: accountId },
};
const line = (catalogItemId: string, quantity: number) => ({ catalogItemId, selectedOptions: [], quantity });

describeDb("counting many cards in at once", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let services: ReturnType<typeof inventoryModule.createServices>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "stock_intake");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    services = inventoryModule.createServices(pools.inventory, {});
    await pools.inventory.query(`INSERT INTO inventory_storage_locations
      (storage_location_id, account_id, name, ship_from_code) VALUES
      ('loc_intake', 'acc_intake', 'Shelf', 'S1'), ('loc_other', 'acc_other', 'Shelf', 'S1')`);
    await pools.inventory.query(`INSERT INTO inventory_catalog_items (catalog_item_id, title, status) VALUES
      ('cat_one', 'One', 'active'), ('cat_two', 'Two', 'active'), ('cat_draft', 'Draft', 'draft')`);
  });

  const intake = (lines: ReturnType<typeof line>[], attempt: string = randomUUID(), storageLocationId = "loc_intake") =>
    services.items.intakeStock({ accountId, storageLocationId, lines }, withInventoryMutationAttempt(context, attempt));
  const written = async () =>
    (
      await pools.inventory.query<{ stream_id: string; event_type: string }>(
        "SELECT stream_id, event_type FROM event_store_events ORDER BY global_position",
      )
    ).rows;

  it("answers a repeated attempt with the first result and adds nothing again", async () => {
    const attempt = randomUUID();
    const added = await intake([line("cat_one", 2), line("cat_two", 3)], attempt);
    expect(added).toMatchObject({ quantityAdded: 5, lines: [{ created: true }, { created: true }] });
    expect(await intake([line("cat_one", 2), line("cat_two", 3)], attempt)).toEqual(added);
    await expect(intake([line("cat_one", 9)], attempt)).rejects.toThrow("conflicts");
    expect((await written()).map((event) => event.event_type)).toEqual([
      "inventory.item.created",
      "inventory.item.created",
    ]);
  });

  it("adds to the same item before and after the read model has it", async () => {
    const first = await intake([line("cat_one", 2)]);
    const itemId = first.lines[0]!.itemId;
    expect((await intake([line("cat_one", 1)])).lines).toEqual([
      { catalogItemId: "cat_one", itemId, quantity: 1, created: false },
    ]);
    await pools.inventory.query(
      `INSERT INTO inventory_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       SELECT $1, 'acc_intake', 'cat_one', payload ->> 'productId', 'loc_intake', 3
       FROM event_store_events WHERE stream_id = $2 AND event_type = 'inventory.item.created'`,
      [itemId, `inventory.item-${itemId}`],
    );
    expect((await intake([line("cat_one", 4)])).lines[0]).toMatchObject({ itemId, created: false });
    const [card] = await services.items.readIntakeCards("acc_intake", ["cat_one"]);
    expect(card!.choices.map((choice) => choice.onHand)).toEqual([3]);
    expect(await services.items.readIntakeCards("acc_other", ["cat_one"])).toMatchObject([
      { choices: [{ onHand: 0 }] },
    ]);
  });

  it("adds nothing when a later card fails after an earlier one was written", async () => {
    const { lines } = await intake([line("cat_two", 1)]);
    const before = await written();
    // The read model names an item whose history does not exist, so its adjustment is refused.
    await pools.inventory.query(
      `INSERT INTO inventory_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       SELECT 'inv_lost', 'acc_intake', 'cat_two', payload ->> 'productId', 'loc_intake', 1
       FROM event_store_events WHERE stream_id = $1`,
      [`inventory.item-${lines[0]!.itemId}`],
    );
    await expect(intake([line("cat_one", 1), line("cat_two", 1)])).rejects.toMatchObject({
      lineIndex: 1,
      catalogItemId: "cat_two",
    });
    expect(await written()).toEqual(before);
  });

  it("refuses another account's location and a card that is not active", async () => {
    await expect(intake([line("cat_one", 1)], randomUUID(), "loc_other")).rejects.toThrow("location not found");
    await expect(intake([line("cat_one", 1), line("cat_draft", 1)])).rejects.toMatchObject({ lineIndex: 1 });
    expect(await written()).toEqual([]);
  });
});
