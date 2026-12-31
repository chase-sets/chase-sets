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
import type { InventoryReceiptFact } from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "../../../index";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import type { StockIntakeRequest } from "../api/stock-intake";
import type { StockIntakeCost } from "../domain/intake-cost";
import { soldStockCosts } from "../domain/sold-stock-cost";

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

  describe("one cost for all the cards", () => {
    const add = (cost: StockIntakeCost, lines: StockIntakeRequest["lines"], attempt: string = randomUUID()) =>
      services.items.intakeStock(
        { accountId, storageLocationId: "loc_intake", lines, cost },
        withInventoryMutationAttempt(context, attempt),
      );
    const receipts = async () =>
      (
        await pools.inventory.query<{ receipt: InventoryReceiptFact }>(
          `SELECT payload -> 'receipt' AS receipt FROM event_store_events
           WHERE payload ? 'receipt' ORDER BY global_position`,
        )
      ).rows.map((row) => row.receipt);

    const itemCosts = async () =>
      (
        await pools.inventory.query<{ amount: string | null; currency: string | null }>(
          `SELECT payload ->> 'acquisitionCostAmount' AS amount, payload ->> 'acquisitionCostCurrencyCode' AS currency
           FROM event_store_events WHERE event_type = 'inventory.item.created' ORDER BY global_position`,
        )
      ).rows;

    it("records every cent of a total once, however often it is sent", async () => {
      const attempt = randomUUID();
      const total = { kind: "actual", currencyCode: "USD", totalAmount: "10.00" } as const;
      const lines = [line("cat_one", 3), line("cat_two", 4)];
      const added = await add(total, lines, attempt);
      expect(await add(total, lines, attempt)).toEqual(added);
      await expect(add({ ...total, totalAmount: "11.00" }, lines, attempt)).rejects.toThrow("conflicts");
      const recorded = await receipts();
      expect(recorded).toMatchObject([
        { quantity: 3, status: "actual", totalCents: "429" },
        { quantity: 4, status: "actual", totalCents: "571" },
      ]);
      expect(
        recorded
          .flatMap((receipt) => receipt.allocation)
          .reduce((cents, run) => cents + run.quantity * Number(run.unitCents), 0),
      ).toBe(1000);
      expect(await itemCosts()).toEqual([
        { amount: "1.43", currency: "USD" },
        { amount: "1.43", currency: "USD" },
      ]);
    });

    it("records a rate of the market value sent as an estimate, and nothing for a card without one", async () => {
      services = inventoryModule.createServices(pools.inventory, {
        readStockMarketPrices: async (products) =>
          products.map(({ catalogItemId }) => (catalogItemId === "cat_one" ? "2.00" : null)),
      });
      const cost = { kind: "market-rate-v2", rateBps: 7000, deductionCents: 0 } as const;
      const lines = [line("cat_one", 2), line("cat_two", 1)];
      const preview = await services.items.previewIntakeCost({ lines, cost });
      expect(preview.lines.map(({ totalAmount }) => totalAmount)).toEqual(["2.80", null]);
      expect(await written()).toEqual([]);
      // The market moves before the seller adds the cards.
      services = inventoryModule.createServices(pools.inventory, {
        readStockMarketPrices: async (products) => products.map(() => "50.00"),
      });
      await add(
        cost,
        lines.map((entry, index) => ({ ...entry, marketUnitAmount: preview.lines[index]!.marketUnitAmount })),
      );
      expect(await receipts()).toMatchObject([
        { status: "estimated", totalCents: "280", estimate: { marketUnitAmount: "2.00", rateBps: 7000 } },
        { status: "unknown", totalCents: null },
      ]);
      expect(await itemCosts()).toEqual([
        { amount: "1.40", currency: "USD" },
        { amount: null, currency: null },
      ]);
    });

    it("costs stock sold oldest first across a held item's receipts", async () => {
      const first = await add({ kind: "actual", currencyCode: "USD", totalAmount: "1.00" }, [line("cat_one", 3)]);
      await add({ kind: "market-rate-v2", rateBps: 5000, deductionCents: 0 }, [
        { ...line("cat_one", 2), marketUnitAmount: "9.00" },
      ]);
      expect(first.lines).toHaveLength(1);
      const movements = (await receipts()).map((receipt, index) => ({
        eventId: `receipt_${index}`,
        quantity: receipt.quantity,
        receipt,
      }));
      const sale = (eventId: string, quantity: number) => ({ eventId, quantity: -quantity, receipt: null });
      expect(
        Object.fromEntries(
          soldStockCosts([...movements, sale("early", 3), sale("late", 2)], new Set(["early", "late"])),
        ),
      ).toEqual({ early: { cents: "100", estimated: false }, late: { cents: "900", estimated: true } });
    });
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

  it("tells how many copies there are when a card's items add up to more than one item can hold", async () => {
    const { lines } = await intake([line("cat_one", 1)]);
    await pools.inventory.query(
      `INSERT INTO inventory_items
         (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity)
       SELECT item_id, 'acc_intake', 'cat_one', payload ->> 'productId', 'loc_intake', 2147483647
       FROM event_store_events, unnest(ARRAY['inv_first', 'inv_second']) AS item_id
       WHERE stream_id = $1`,
      [`inventory.item-${lines[0]!.itemId}`],
    );
    const [card] = await services.items.readIntakeCards("acc_intake", ["cat_one"]);
    expect(card!.choices.map((choice) => choice.onHand)).toEqual([4_294_967_294]);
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
