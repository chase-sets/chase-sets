import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase, drainLocalProjectionHandlerSets } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "../../../index";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import { cancelExternalChannelSale } from "../../channel-sales/api/cancellation";
import { createInventoryExternalChannelSaleRuntime } from "../../channel-sales/api/runtime";
import { createInventoryHoldCollisionRuntime } from "../../hold-collisions/api/runtime";
import { readSoldStockCosts } from "../read-model/sold-stock-costs";
import type { SlabCorrectionRefusal } from "../domain/slab-correction";
import { receiptFact } from "../domain/receipt-cost";
import type { InventoryProductSchema } from "../integrations/catalog/versioning";
import { buildInventoryItemProjectionHandlers } from "../read-model/projection";
import type { SlabCorrectionPorts } from "../api/slab-correction";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for slab correction DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const accountId = "acc_slabs" as never;
const context: EventStoreContext = {
  tenantId: "tnt_slabs" as never,
  audit: { performedByUserId: "usr_slabs" as never, forAccountId: accountId },
};
const attempt = () => withInventoryMutationAttempt(context, randomUUID());
const dimension = (id: string, name: string, options: readonly string[], form?: string) => ({
  dimensionId: id,
  dimensionName: name,
  required: true,
  appliesWhen: form ? [{ dimensionId: "form", optionIds: [form] }] : [],
  allowedOptions: options.map((label) => ({ optionId: label.toLowerCase(), code: label.toLowerCase(), label })),
});
const dimensions = [
  dimension("form", "Form", ["Raw", "Graded"]),
  dimension("company", "Grading Company", ["PSA", "CGC"], "graded"),
  dimension("grade", "Grade", ["9.5", "10"], "graded"),
];
const schema: InventoryProductSchema = {
  canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
  dimensions,
};
const options = (grade: string, company = "cgc") => [
  { dimensionId: "form", optionId: "graded" },
  { dimensionId: "company", optionId: company },
  { dimensionId: "grade", optionId: grade },
];
const choice = (gradeOptionId: string, companyOptionId = "cgc") => ({ companyOptionId, gradeOptionId });

describeDb("correcting a graded card", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let services: ReturnType<typeof inventoryModule.createServices>;
  /** What was asked of the card's listings and channels, in order. */
  let asked: string[];
  let channels: { refusal: SlabCorrectionRefusal | null; ownListing: boolean; ebayConnectionId: string | null };
  let lastLook: SlabCorrectionRefusal | null;
  let past: { behind: boolean };
  let moves: unknown[];
  let fail: string | null;
  /** What happens between the last look at the channels and the move. */
  let afterLook: () => Promise<unknown>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "slab_correction");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    asked = [];
    channels = { refusal: null, ownListing: false, ebayConnectionId: null };
    lastLook = null;
    past = { behind: false };
    moves = [];
    fail = null;
    afterLook = async () => undefined;
    const step = async <T>(name: string, answer: T) => {
      asked.push(name);
      if (fail === name) {
        fail = null;
        throw new Error(name + " stopped");
      }
      return answer;
    };
    const slabCorrection: SlabCorrectionPorts = {
      listings: {
        readListing: async () => ({ listingId: "lst_open", unfinished: false }),
        withdrawListings: () => step("withdraw", ["lst_old"]),
        remakeDraft: ({ itemId, earlierItemIds }) =>
          step("draft", { listingId: `draft of ${itemId} after ${earlierItemIds.length}`, unfinished: false }),
      },
      channels: {
        readChannels: () => step("channels", channels),
        prepareItem: async () => {
          const answer = await step("prepare", lastLook);
          await afterLook();
          return answer;
        },
        readEarlierItems: async () => past,
        moveAddedListing: (move) => {
          moves.push(move);
          return step("move eBay listing", past);
        },
      },
    };
    services = inventoryModule.createServices(pools.inventory, { slabCorrection });
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived)
       VALUES ('loc_shelf','acc_slabs','Shelf','S1','{}',false)`,
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id,title,status,product_schema)
       VALUES ('cat_card','Dragonite','active',$1)`,
      [JSON.stringify(schema)],
    );
  });

  const project = async () => {
    const handlers = buildInventoryItemProjectionHandlers(pools.inventory);
    const { rows } = await pools.inventory.query<Record<string, never>>(
      "SELECT * FROM event_store_events WHERE starts_with(stream_id,'inventory.item-') ORDER BY global_position",
    );
    for (const row of rows)
      await handlers[row.event_type as string]?.({
        eventId: row.event_id,
        eventType: row.event_type,
        streamId: row.stream_id,
        streamVersion: Number(row.stream_version),
        globalPosition: row.global_position,
        data: row.payload,
        timing: {
          occurredAt: new Date(row.occurred_at!).toISOString(),
          recordedAt: new Date(row.recorded_at!).toISOString(),
        },
      } as never);
  };
  const add = async (change: object = {}) =>
    (
      await services.items.createItem(
        {
          accountId,
          catalogItemId: "cat_card",
          selectedOptions: options("9.5"),
          certificationNumber: "12345678",
          storageLocationId: "loc_shelf",
          totalQuantity: 1,
          acquisitionCostAmount: "40.00",
          acquisitionCostCurrencyCode: "USD",
          acquisitionOccurrence: {
            kind: "occurred",
            occurredAt: "2026-03-01T00:00:00.000Z",
            source: "seller-supplied",
          },
          ...change,
        } as never,
        attempt(),
      )
    ).itemId as string;
  const correct = (itemId: string, change: object = {}) =>
    services.slabCorrections!.correctSlab(
      { accountId, itemId, ...choice("10"), certificationNumber: "12345678", ...change },
      context,
    );
  const read = (itemId: string) => services.slabCorrections!.readSlabCorrection({ accountId, itemId }, context);
  const history = async (itemId: string) =>
    (
      await pools.inventory.query<{ event_type: string; payload: Record<string, unknown> }>(
        "SELECT event_type,payload FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version",
        ["inventory.item-" + itemId],
      )
    ).rows;
  /** Items in stock with their grade, from the events. */
  const stock = async () => {
    const { rows } = await pools.inventory.query<{ stream_id: string; grade: string | null; quantity: number }>(
      `SELECT stream_id,max(payload->'gradedCard'->>'grade') AS grade,
         sum(coalesce((payload->>'quantityDelta')::int,(payload->>'totalQuantity')::int,0))::int AS quantity
       FROM event_store_events WHERE starts_with(stream_id,'inventory.item-') GROUP BY stream_id`,
    );
    return rows.filter(({ quantity }) => quantity > 0).map(({ grade, quantity }) => ({ grade, quantity }));
  };
  const itemOf = (result: Awaited<ReturnType<typeof correct>>) => {
    expect(result).toMatchObject({ outcome: "corrected" });
    return (result as Extract<NonNullable<typeof result>, { outcome: "corrected" }>).itemId;
  };

  it("moves the card to an item with the right grade, its cost, purchase date and place", async () => {
    const old = await add();
    const corrected = itemOf(await correct(old));
    expect(asked).toEqual(["channels", "withdraw", "prepare", "move eBay listing", "draft"]);
    expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
    expect((await history(old)).at(-1)).toMatchObject({
      event_type: "inventory.item.adjusted",
      payload: {
        quantityDelta: -1,
        reason: "Card details corrected",
        reasonCode: "correction",
        note: "CGC 10 12345678",
        correctedToItemId: corrected,
      },
    });
    const [created, ...rest] = await history(corrected);
    expect(rest).toEqual([]);
    expect(created!.payload).toMatchObject({
      correctedFromItemId: old,
      totalQuantity: 1,
      storageLocationId: "loc_shelf",
      gradedCard: { gradingCompany: "CGC", grade: "10", certificationNumber: "12345678" },
      acquisitionCostAmount: "40.00",
      acquisitionCostCurrencyCode: "USD",
      acquisitionOccurrence: { kind: "occurred", occurredAt: "2026-03-01T00:00:00.000Z" },
    });
    await project();
    expect(await read(old)).toMatchObject({ refusal: "already-corrected", laterItemId: corrected, grade: "9.5" });
    const now = await read(corrected);
    expect(now).toMatchObject({
      title: "Dragonite",
      company: "CGC",
      grade: "10",
      certificationNumber: "12345678",
      refusal: null,
      earlierItemId: old,
      laterItemId: null,
    });
    expect(now!.choices.map(({ company, grade, current }) => [company, grade, current])).toEqual([
      ["PSA", "9.5", false],
      ["PSA", "10", false],
      ["CGC", "9.5", false],
      ["CGC", "10", true],
    ]);
  });

  it("makes one item however often and however many at once it is asked", async () => {
    const old = await add();
    const answers = await Promise.all([correct(old), correct(old), correct(old)]);
    const first = itemOf(answers[0]!);
    for (const answer of answers) expect(itemOf(answer)).toBe(first);
    expect(itemOf(await correct(old))).toBe(first);
    expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
    // Two different corrections at once: one is made, and the other is told so.
    const other = await add({ certificationNumber: "23456789" });
    const both = await Promise.all([
      correct(other, { certificationNumber: "23456789" }),
      correct(other, { certificationNumber: "34567890" }),
    ]);
    expect(both.map((answer) => answer!.outcome).sort()).toEqual(["corrected", "refused"]);
    expect(both.find((answer) => answer!.outcome === "refused")).toMatchObject({ reason: "already-corrected" });
    expect(await stock()).toHaveLength(2);
    // Other details are not what it became, so they are not taken for the same request.
    expect(await correct(old, { certificationNumber: "99999999" })).toEqual({
      outcome: "refused",
      reason: "already-corrected",
      itemId: first,
    });
  });

  it.each(["withdraw", "channels", "prepare", "move eBay listing", "draft"])(
    "goes on after it stopped at: %s",
    async (name) => {
      const old = await add();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      fail = name;
      const moved = name === "move eBay listing" || name === "draft";
      if (moved) {
        expect(await correct(old)).toMatchObject({
          outcome: "corrected",
          listing: { listingId: null, unfinished: true },
        });
        expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
      } else {
        await expect(correct(old)).rejects.toThrow(name + " stopped");
        expect(await stock()).toEqual([{ grade: "9.5", quantity: 1 }]);
      }
      const corrected = itemOf(await correct(old));
      expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
      expect(asked.slice(-2)).toEqual(["move eBay listing", "draft"]);
      expect(await services.slabCorrections!.remakeSlabDraft({ accountId, itemId: corrected }, context)).toEqual({
        listingId: `draft of ${corrected} after 1`,
        unfinished: false,
      });
    },
  );

  it("changes nothing while a channel sells the card or may sell it", async () => {
    const old = await add();
    channels = { refusal: "ebay-managed", ownListing: false, ebayConnectionId: "chn_shop" };
    expect(await correct(old)).toEqual({ outcome: "refused", reason: "ebay-managed" });
    expect(asked).toEqual(["channels"]);
    expect(await read(old)).toMatchObject({ refusal: "ebay-managed" });
    // It was free, and is not any more in the last look before the card moves.
    channels = { refusal: null, ownListing: true, ebayConnectionId: "chn_shop" };
    lastLook = "order";
    expect(await correct(old)).toEqual({ outcome: "refused", reason: "order" });
    expect(await history(old)).toHaveLength(1);
    expect(await stock()).toEqual([{ grade: "9.5", quantity: 1 }]);
    lastLook = null;
    itemOf(await correct(old));
  });

  it("takes a sale that comes between the last look at eBay and the move out of the corrected item", async () => {
    const old = await add();
    // eBay's order is read for the old item in the gap, and stored once the card has moved.
    let order: ReturnType<typeof saleOf> | null = null;
    afterLook = async () => (order = saleOf(old));
    const corrected = itemOf(await correct(old));
    expect(await services.channelSales.record(order!, context)).toMatchObject({
      status: "committed",
      sale: { inventoryItemId: old, appliedQuantity: 1, refusedQuantity: 0 },
    });
    expect(await stock()).toEqual([]);
    expect((await history(corrected)).at(-1)!.payload).toMatchObject({ itemId: corrected, quantityDelta: -1 });
    // Stored before the card moves, it takes the old item's stock and there is nothing left to correct.
    const other = await add({ certificationNumber: "23456789" });
    afterLook = () => sell(other, "other");
    expect(await correct(other, { certificationNumber: "23456789" })).toEqual({
      outcome: "refused",
      reason: "none-in-stock",
    });
    expect(await stock()).toEqual([]);
  });

  it("refuses without touching a listing", async () => {
    const old = await add();
    await add({ certificationNumber: "77777777" });
    await project();
    expect(await correct(old, choice("9.5"))).toMatchObject({ reason: "unchanged" });
    expect(await correct(old, choice("10", "raw"))).toMatchObject({
      reason: "card",
    });
    expect(await correct(old, choice("8"))).toMatchObject({ reason: "card" });
    expect(await correct(old, { certificationNumber: "77777777" })).toMatchObject({ reason: "certificate" });
    const two = await add({ certificationNumber: null, totalQuantity: 2 });
    expect(await correct(two, { certificationNumber: null })).toMatchObject({ reason: "several" });
    const held = await add({ certificationNumber: "55555555" });
    await project();
    await services.holds.createHold(
      {
        accountId,
        itemId: held,
        quantity: 1,
        purpose: "manual",
        reason: "Set aside",
        notes: null,
        sourceRef: null,
      } as never,
      attempt(),
    );
    expect(await correct(held, { certificationNumber: "55555555" })).toMatchObject({ reason: "held" });
    expect(await read(held)).toMatchObject({ refusal: "held" });
    const sold = await add({ certificationNumber: "66666666" });
    await project();
    await services.items.adjustItem(
      { accountId, itemId: sold, quantityDelta: -1, reason: "Gone", reasonCode: "damaged" } as never,
      attempt(),
    );
    expect(await correct(sold, { certificationNumber: "66666666" })).toMatchObject({ reason: "none-in-stock" });
    expect(asked.filter((name) => name !== "channels")).toEqual([]);
  });

  it("finds a number that came into use in the step that moves the card", async () => {
    const old = await add();
    // The list of items does not show this one yet.
    await add({ certificationNumber: "77777777" });
    expect(await correct(old, { certificationNumber: "77777777" })).toMatchObject({ reason: "certificate" });
    expect(await stock()).toEqual(expect.arrayContaining([{ grade: "9.5", quantity: 1 }]));
  });

  const saleOf = (itemId: string, orderLineIdentity = "line") =>
    ({
      accountId,
      inventoryItemId: itemId,
      listingId: "lst_old",
      storageLocationId: "loc_shelf",
      saleKey: { version: "v1", providerKey: "ebay", sellerEnvironmentLineage: "shop", orderLineIdentity },
      requestedQuantity: 1,
      unitPriceAmount: "90.00",
      currencyCode: "USD",
      soldAt: "2026-12-30T12:00:00.000Z",
    }) as const;
  const sell = (itemId: string, line?: string) => services.channelSales.record(saleOf(itemId, line), context);

  it("takes a sale that a channel reports for the earlier item out of the corrected one, once", async () => {
    const old = await add();
    const second = itemOf(await correct(old));
    await project();
    const third = itemOf(await correct(second, choice("9.5")));
    const sold = await sell(old);
    // The sale keeps the item the channel named, so asking again is the same sale.
    expect(sold).toMatchObject({
      status: "committed",
      sale: { inventoryItemId: old, appliedQuantity: 1, refusedQuantity: 0 },
    });
    expect(await sell(old)).toEqual(sold);
    expect(await stock()).toEqual([]);
    expect((await history(third)).at(-1)).toMatchObject({
      event_type: "inventory.item.adjusted",
      payload: { itemId: third, quantityDelta: -1, reasonCode: "sold-external-channel" },
    });
    // What the card cost is found, and a cancellation names the item the stock left.
    const { sale } = sold as Extract<typeof sold, { status: "committed" }>;
    const eventId = sale.inventoryAdjustmentEventId!;
    expect((await readSoldStockCosts(pools.inventory, accountId, [{ itemId: old, eventId }])).get(eventId)).toEqual(
      (await readSoldStockCosts(pools.inventory, accountId, [{ itemId: third, eventId }])).get(eventId),
    );
    expect((await readSoldStockCosts(pools.inventory, accountId, [{ itemId: old, eventId }])).size).toBe(1);
    await cancelExternalChannelSale(
      { eventStore: createPostgresEventStore({ pool: pools.inventory }), db: pools.inventory },
      { accountId, saleKey: saleOf(old).saleKey },
      context,
    );
    const { rows: cancelled } = await pools.inventory.query(
      "SELECT payload FROM event_store_events WHERE event_type='inventory.external-channel-sale.cancelled'",
    );
    expect(cancelled).toMatchObject([{ payload: { inventoryItemId: third, listingId: "lst_old" } }]);
    expect(await sell(old, "another")).toMatchObject({ sale: { appliedQuantity: 0, refusedQuantity: 1 } });
    // Only what a channel sold follows the card. A seller changes the item they see.
    await expect(
      services.items.adjustItem(
        { accountId, itemId: old, quantityDelta: -1, reason: "Gone", reasonCode: "damaged" } as never,
        attempt(),
      ),
    ).rejects.toThrow();
  });

  it.each([1, 2])(
    "never counts a sale of nothing when the correction comes after its read %i of the card",
    async (at) => {
      const old = await add();
      const store = createPostgresEventStore({ pool: pools.inventory });
      let reads = 0;
      const deps = {
        eventStore: {
          ...store,
          readStream: async (input: Parameters<typeof store.readStream>[0]) => {
            const read = await store.readStream(input);
            if (input.streamId === "inventory.item-" + old && ++reads === at) itemOf(await correct(old));
            return read;
          },
        },
        checkpointStore: createPostgresProjectionStore({ db: pools.inventory }),
        db: pools.inventory,
      };
      const interrupted = createInventoryExternalChannelSaleRuntime(deps, createInventoryHoldCollisionRuntime(deps));
      await expect(interrupted.record(saleOf(old), context)).rejects.toMatchObject({ code: "concurrency_conflict" });
      expect(await stock()).toEqual([{ grade: "10", quantity: 1 }]);
      expect(await sell(old)).toMatchObject({ sale: { appliedQuantity: 1 } });
      expect(await stock()).toEqual([]);
    },
  );

  const count = (itemId: string) => services.channelSales.stockCount({ accountId, inventoryItemId: itemId });
  const occurredAt = async (itemId: string, version: number) =>
    (
      await pools.inventory.query<{ at: Date }>(
        "SELECT occurred_at AS at FROM event_store_events WHERE stream_id=$1 AND stream_version=$2",
        ["inventory.item-" + itemId, version],
      )
    ).rows[0]!.at.toISOString();
  const drain = () => drainLocalProjectionHandlerSets("inventory", pools.inventory, services.projectors);
  const recount = (itemId: string, quantityDelta = 1) =>
    services.items.adjustItem(
      { accountId, itemId, quantityDelta, reason: "Recounted", reasonCode: "correction" } as never,
      attempt(),
    );

  it("is no count of the stock, and what the seller counts on the corrected item is one of the card", async () => {
    const old = await add();
    await drain();
    const before = await count(old);
    expect(before).toMatchObject({ correctedAt: null });
    const second = itemOf(await correct(old));
    await drain();
    const third = itemOf(await correct(second, choice("9.5")));
    await drain();
    // A sale of the old item is still judged by when its card came into stock.
    expect(await count(old)).toEqual(before);
    // At once, also while the ledger doesn't show it yet: a sale recorded by then is not asked about again.
    await recount(third);
    expect(await count(old)).toEqual({ ...before!, correctedAt: await occurredAt(third, 2) });
    // A file that set the corrected item's quantity counted the card, and one that added to it did not.
    for (const [batch, mode, at] of [
      ["added", "add", "2099-01-02T00:00:00.000Z"],
      ["set", "replace", "2099-01-01T00:00:00.000Z"],
    ]) {
      await pools.inventory.query(
        `INSERT INTO inventory_import_batches (batch_id,account_id,status,quantity_mode,created_at,updated_at)
         VALUES ($1,$2,'committed',$3,$4,$4)`,
        [batch, accountId, mode, at],
      );
      await pools.inventory.query(
        `INSERT INTO inventory_import_batch_rows
          (row_id,batch_id,row_number,status,quantity_mode,committed_inventory_item_id,committed_at,created_at,updated_at)
         VALUES ($1,$1,1,'committed',$2,$3,$4,$4,$4)`,
        [batch, mode, third, at],
      );
      expect((await count(old))!.countedAt).toBe(mode === "add" ? before!.countedAt : at);
    }
  });

  it("leaves a count the seller made before it, and one of a card that came to the old item since", async () => {
    const old = await add();
    await recount(old);
    await recount(old, -1);
    const corrected = itemOf(await correct(old, { certificationNumber: "87654321" }));
    await drain();
    expect(await count(old)).toMatchObject({ correctedAt: await occurredAt(old, 3) });
    await recount(old);
    await recount(corrected);
    await drain();
    // The old item has a card of its own again, which no count of the corrected one says anything about.
    expect(await count(old)).toMatchObject({ correctedAt: await occurredAt(old, 5) });
  });

  it("leaves the count alone when only a cost was corrected", async () => {
    const old = await add();
    await drain();
    const before = await count(old);
    const { rows } = await pools.inventory.query<{ event_id: string }>(
      "SELECT event_id FROM event_store_events WHERE stream_id=$1",
      ["inventory.item-" + old],
    );
    await changeCost(old, rows[0]!.event_id);
    await drain();
    expect(await count(old)).toEqual(before);
  });

  it("knows its own number however it is written", async () => {
    const old = await add({ certificationNumber: "#1234 5678" });
    await project();
    const corrected = itemOf(await correct(old));
    expect((await history(corrected))[0]!.payload.gradedCard).toMatchObject({ certificationNumber: "12345678" });
  });

  const changeCost = (itemId: string, correctsEntryId: string) =>
    services.items.adjustItem(
      {
        itemId,
        accountId,
        quantityDelta: 0,
        reason: "Typo",
        reasonCode: "correction",
        correctsEntryId,
        receiptCost: { kind: "actual", currencyCode: "USD", unitAmount: "60.00" },
      } as never,
      attempt(),
    );

  it("changes no cost on an item for any card that left it as another one", async () => {
    const old = await add();
    itemOf(await correct(old, { certificationNumber: "87654321" }));
    await services.items.adjustItem(
      {
        itemId: old,
        accountId,
        quantityDelta: 1,
        reason: "Bought another",
        reasonCode: "correction",
        receiptCost: { kind: "actual", currencyCode: "USD", unitAmount: "50.00" },
      } as never,
      attempt(),
    );
    await project();
    itemOf(await correct(old, { certificationNumber: "11223344" }));
    const { rows } = await pools.inventory.query<{ event_id: string }>(
      "SELECT event_id FROM event_store_events WHERE stream_id=$1 AND payload ? 'receipt' ORDER BY stream_version",
      ["inventory.item-" + old],
    );
    expect(rows).toHaveLength(2);
    for (const { event_id } of rows)
      await expect(changeCost(old, event_id)).rejects.toThrow("Change its cost on the item it is now.");
  });

  it("carries a cost the seller changes while the card moves", async () => {
    const old = await add();
    const firstEvent = async (streamId: string) =>
      (
        await pools.inventory.query<{ event_id: string }>(
          "SELECT event_id FROM event_store_events WHERE stream_id=$1 ORDER BY stream_version",
          [streamId],
        )
      ).rows[0]!.event_id;
    const receiptId = await firstEvent("inventory.item-" + old);
    const store = createPostgresEventStore({ pool: pools.inventory });
    const client = await pools.inventory.connect();
    let moving: ReturnType<typeof correct>;
    try {
      await client.query("BEGIN");
      await store.appendToStreamInTransaction(client, {
        streamId: "inventory.receipt-cost-" + old,
        expectedVersion: "no_stream",
        context,
        events: [
          {
            eventType: "inventory.receipt.cost-corrected",
            payload: {
              itemId: old,
              receiptId,
              correctsEntryId: receiptId,
              reason: "Typo",
              receipt: receiptFact(1, { kind: "actual", currencyCode: "USD", unitAmount: "55.00" }),
            },
          },
        ],
      });
      moving = correct(old);
      await vi.waitFor(
        async () => {
          await client.query("SELECT pg_stat_clear_snapshot()");
          const { rows } = await client.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
          );
          expect(rows).not.toEqual([]);
        },
        { timeout: 10_000, interval: 50 },
      );
      await client.query("COMMIT");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    const corrected = itemOf(await moving);
    // It names the purchase it continues, for the turnaround figures, and so does the next correction.
    expect((await history(corrected))[0]!.payload).toMatchObject({
      acquisitionCostAmount: "55.00",
      correctedFromReceipt: { receiptId, entryId: await firstEvent("inventory.receipt-cost-" + old) },
    });
    await project();
    // From now on the card's cost is changed on the item it is now.
    await expect(changeCost(old, await firstEvent("inventory.receipt-cost-" + old))).rejects.toThrow(
      "Change its cost on the item it is now.",
    );
    const itsReceipt = await firstEvent("inventory.item-" + corrected);
    await changeCost(corrected, itsReceipt);
    const next = itemOf(await correct(corrected, choice("9.5")));
    expect((await history(next))[0]!.payload).toMatchObject({
      acquisitionCostAmount: "60.00",
      correctedFromReceipt: {
        receiptId: itsReceipt,
        entryId: await firstEvent("inventory.receipt-cost-" + corrected),
      },
    });
  });

  it("finishes every earlier item's eBay listing, and never gives one to an item that was corrected again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const old = await add();
    fail = "move eBay listing";
    const second = itemOf(await correct(old));
    await project();
    const third = itemOf(await correct(second, choice("9.5")));
    expect(moves.at(-1)).toEqual({ accountId, itemId: third, earlierItemIds: [second, old] });
    const done = asked.length;
    expect(itemOf(await correct(old))).toBe(second);
    expect(asked).toHaveLength(done);
  });

  it("says that a correction isn't finished while something of it is left on a channel", async () => {
    const old = await add();
    past = { behind: true };
    const answer = await correct(old);
    const corrected = itemOf(answer);
    expect(answer).toMatchObject({ listing: { listingId: expect.any(String), unfinished: true } });
    expect((await read(corrected))!.listing.unfinished).toBe(true);
    const retry = () => services.slabCorrections!.remakeSlabDraft({ accountId, itemId: corrected }, context);
    expect(await retry()).toMatchObject({ unfinished: true });
    past = { behind: false };
    expect(await retry()).toMatchObject({ unfinished: false });
    expect((await read(corrected))!.listing.unfinished).toBe(false);
  });

  it("corrects only the account's own card, and a corrected card again", async () => {
    const old = await add();
    expect(
      await services.slabCorrections!.readSlabCorrection({ accountId: "acc_other", itemId: old }, context),
    ).toBeNull();
    await expect(correct(old, { accountId: "acc_other" })).rejects.toThrow("not authorized");
    const second = itemOf(await correct(old));
    await project();
    const third = itemOf(await correct(second, choice("9.5")));
    expect(asked.at(-1)).toBe("draft");
    expect(await stock()).toEqual([{ grade: "9.5", quantity: 1 }]);
    expect((await history(third))[0]!.payload).toMatchObject({ correctedFromItemId: second });
  });
});
