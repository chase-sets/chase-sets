import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { RecordExternalChannelSale } from "@chase-sets/inventory/server";
import { buildChannelConnectionProjectionHandlers } from "../../connections/read-model/projection";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { readOrderAttention } from "../../connection-attention/read-model/order-contributions";
import { createEbayOrderRuntime } from "../api/runtime";
import { endEbayListingSales, startEbayListingSales } from "../read-model/store";
import { ebayOrder } from "./ebay-order-fixtures";

const f = fixture("orders");
const variation = createHash("sha256").update("test").digest("hex");
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
type Order = ReturnType<typeof ebayOrder>;
const sold = (orderId: string, minutes: number, changes: Parameters<typeof ebayOrder>[1] = {}) =>
  ebayOrder(orderId, { creationDate: minutesAgo(minutes).toISOString(), ...changes });

/** eBay's order list, holding whatever `orders` holds when it is asked. */
const ebay = (orders: Order[]) =>
  vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const filter = new URL(String(input)).searchParams.get("filter")!;
    const [, from, to] = /\[(.+?)\.\.(.+?)\]/u.exec(filter)!;
    const found = orders.filter((order) => String(order.creationDate) >= from! && String(order.creationDate) <= to!);
    return Response.json({ total: found.length, orders: found });
  });

/** A connected seller whose one item, "Dragonite", is eBay listing 123, confirmed between 2 and 1 hours ago. */
async function seller(orders: Order[], transport: typeof fetch = ebay(orders)) {
  const db = f.db();
  const r = f.runtime();
  const { authorizationUrl } = await r.service.start(owner, true);
  const state = new URL(authorizationUrl).searchParams.get("state")!;
  const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
  const target = { accountId: owner, connectionId };
  await createEbaySellerSetupRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    read: setupRead,
    storageLocationAuthority: {
      resolve: async ({ accountId, storageLocationId }) => ({
        accountId,
        storageLocationId,
        revision: 1,
        status: "active",
      }),
    },
  }).select(target, choice(0), context());
  const connected = buildChannelConnectionProjectionHandlers(db);
  for (const event of await r.eventStore.readStream({ streamId: `channels.connection-${connectionId}` }))
    await connected[event.eventType]?.(toTransportEvent(event));
  const link = { ...target, externalListingId: "123", variation };
  await startEbayListingSales(
    db,
    {
      ...link,
      listingId: "listing-a",
      inventoryItemId: "item-a",
      countedFrom: minutesAgo(120),
      salesFrom: minutesAgo(60),
      soldBefore: 0,
    },
    new Date().toISOString(),
  );
  // Inventory keeps one sale per key, however often it is told.
  const sales = new Set<string>();
  const recorder = vi.fn<RecordExternalChannelSale>(async (command) => {
    sales.add(JSON.stringify(command.saleKey));
    return { status: "committed", sale: command as never };
  });
  const service = createEbayOrderRuntime({
    db,
    ebayConnection: r.service,
    channelSaleRecorder: recorder,
    transport,
  });
  return {
    db,
    feed: r.feed,
    link,
    recorder,
    sales,
    service,
    target,
    /** Makes the next read due as if ten minutes had passed since the last. */
    later: () =>
      db.query(
        "UPDATE channels_ebay_order_reads SET due_at=now(),read_through=read_through-interval '10 minutes' WHERE connection_id=$1",
        [connectionId],
      ),
    lines: async () =>
      (
        await db.query<{ order_id: string; state: string; detail: string | null; cancelled: boolean }>(
          "SELECT order_id,state,detail,cancelled FROM channels_ebay_order_lines WHERE connection_id=$1 ORDER BY order_id",
          [connectionId],
        )
      ).rows,
    attention: async () =>
      (await readOrderAttention(db, owner, connectionId)).items.map((item) => [
        item.externalOrderReference,
        item.reason,
      ]),
  };
}

describe("eBay sales", () => {
  beforeEach(async () => {
    const db = f.db();
    await db.query("TRUNCATE channels_inventory_item_facts,channels_listing_publication_facts CASCADE");
    await db.query(
      `INSERT INTO channels_inventory_item_facts
       (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
       VALUES ('item-a',$1,'printing','storage-1',1,now(),1)`,
      [owner],
    );
    await db.query(
      `INSERT INTO channels_listing_publication_facts
       (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
       VALUES ('listing-a',$1,'item-a','printing',1,'[]','','active','Dragonite',now(),1)`,
      [owner],
    );
  });

  it("records the sale that ended a listing once, however often its order is read", async () => {
    const order = sold("sold-out", 30);
    const shop = await seller([
      order,
      sold("counted", 180),
      sold("elsewhere", 30, { line: { legacyItemId: "999" } }),
      sold("before", 119, { cancelStatus: { cancelState: "CANCELED" } }),
    ]);
    // The rescan that found the listing gone ran before its order was read.
    await endEbayListingSales(shop.db, shop.link);
    expect(await shop.service.readDueOrders()).toBe(1);
    expect(shop.recorder).toHaveBeenCalledOnce();
    expect(shop.recorder.mock.calls[0]![0]).toMatchObject({
      accountId: owner,
      inventoryItemId: "item-a",
      storageLocationId: "storage-1",
      requestedQuantity: 1,
      unitPriceAmount: "15.00",
      currencyCode: "USD",
      soldAt: order.creationDate,
      saleKey: { providerKey: "ebay" },
    });
    const recorded = [{ order_id: "sold-out", state: "recorded", detail: null, cancelled: false }];
    expect(await shop.lines()).toEqual(recorded);
    // Nothing is due straight after, and reading the order again changes nothing.
    expect(await shop.service.readDueOrders()).toBe(0);
    await shop.later();
    expect(await shop.service.readDueOrders()).toBe(1);
    expect(shop.recorder).toHaveBeenCalledOnce();
    expect(await shop.lines()).toEqual(recorded);
    expect(await shop.attention()).toEqual([]);
    expect(await shop.service.salesStatus(shop.target)).toMatchObject({
      access: true,
      listings: 0,
      problem: null,
      readThrough: expect.any(String),
      toCheck: { count: 0, orders: [] },
    });
    const kept = await shop.db.query("SELECT to_jsonb(line)::text AS line FROM channels_ebay_order_lines line");
    expect(JSON.stringify(kept.rows)).not.toMatch(/buyer|Synthetic|Austin|y\.test/u);
  });

  it("finishes a sale that stopped between telling Inventory and noting it", async () => {
    const shop = await seller([sold("stopped", 30)]);
    const record = shop.recorder.getMockImplementation()!;
    shop.recorder.mockImplementationOnce(async (command) => {
      await record(command);
      throw new Error("connection lost");
    });
    await expect(shop.service.readDueOrders()).rejects.toThrow("connection lost");
    expect(await shop.lines()).toMatchObject([{ order_id: "stopped", state: "recording" }]);
    await shop.later();
    await shop.service.readDueOrders();
    expect(await shop.lines()).toMatchObject([{ order_id: "stopped", state: "recorded" }]);
    expect(shop.recorder).toHaveBeenCalledTimes(2);
    expect(shop.sales.size).toBe(1);
  });

  it("asks about a sale made during the listing check and records it only if the seller says so", async () => {
    const shop = await seller([sold("in-check", 90), sold("in-check-counted", 80)]);
    await shop.service.readDueOrders();
    expect(shop.recorder).not.toHaveBeenCalled();
    const status = await shop.service.salesStatus(shop.target);
    expect(status?.toCheck).toMatchObject({
      count: 2,
      orders: [
        { orderId: "in-check-counted", title: "Dragonite", inventoryItemId: "item-a", quantity: 1, reason: "in-check" },
        { orderId: "in-check", reason: "in-check" },
      ],
    });
    expect(await shop.attention()).toEqual([
      ["in-check", "ebay-order-in-check-interval"],
      ["in-check-counted", "ebay-order-in-check-interval"],
    ]);
    const answer = (orderId: string, outcome: string) => ({ orderId, lineItemId: `${orderId}-line`, outcome });
    // Another account's answer changes nothing.
    await shop.service.answerOrder({ ...shop.target, accountId: "acc_other" }, answer("in-check", "record"));
    expect((await shop.service.salesStatus(shop.target))?.toCheck.count).toBe(2);
    await shop.service.answerOrder(shop.target, answer("in-check", "record"));
    const left = await shop.service.answerOrder(shop.target, answer("in-check-counted", "handled"));
    expect(left?.toCheck).toEqual({ count: 0, orders: [] });
    expect(await shop.attention()).toEqual([]);
    expect(await shop.service.readDueOrders()).toBe(1);
    expect(shop.recorder).toHaveBeenCalledOnce();
    expect(await shop.lines()).toMatchObject([
      { order_id: "in-check", state: "recorded" },
      { order_id: "in-check-counted", state: "in-check" },
    ]);
    // Neither comes back when the orders are read again.
    await shop.later();
    await shop.service.readDueOrders();
    expect(shop.recorder).toHaveBeenCalledOnce();
    expect((await shop.service.salesStatus(shop.target))?.toCheck.count).toBe(0);
  });

  it("asks the seller when a recorded sale is cancelled, and forgets one cancelled before that", async () => {
    const orders = [sold("cancelled", 30)];
    const shop = await seller(orders);
    await shop.service.readDueOrders();
    const cancelStatus = { cancelState: "CANCELED" };
    orders.splice(0, 1, { ...orders[0]!, cancelStatus }, sold("never", 20, { cancelStatus }));
    await shop.later();
    await shop.service.readDueOrders();
    expect(shop.recorder).toHaveBeenCalledOnce();
    expect(await shop.lines()).toEqual([{ order_id: "cancelled", state: "recorded", detail: null, cancelled: true }]);
    expect(await shop.attention()).toEqual([["cancelled", "ebay-order-cancelled"]]);
    const done = { orderId: "cancelled", lineItemId: "cancelled-line", outcome: "handled" };
    expect((await shop.service.answerOrder(shop.target, done))?.toCheck.count).toBe(0);
    await shop.later();
    await shop.service.readDueOrders();
    expect(await shop.attention()).toEqual([]);
  });

  it("holds a sale it cannot place and records it once the location is set up", async () => {
    const shop = await seller([sold("unplaced", 30)]);
    await shop.db.query("UPDATE channels_inventory_item_facts SET storage_location_id='storage-2'");
    await shop.service.readDueOrders();
    expect((await shop.service.salesStatus(shop.target))?.toCheck.orders).toMatchObject([
      { orderId: "unplaced", reason: "unmapped", detail: "storage-location-not-bound" },
    ]);
    expect(await shop.attention()).toEqual([["unplaced", "channel-order-unmapped"]]);
    await shop.db.query("UPDATE channels_inventory_item_facts SET storage_location_id='storage-1'");
    await shop.later();
    await shop.service.readDueOrders();
    expect(shop.recorder).toHaveBeenCalledOnce();
    expect(await shop.attention()).toEqual([]);
  });

  it("records a sale once eBay names its SKU", async () => {
    const orders = [sold("unnamed", 30, { line: { sku: undefined } })];
    const shop = await seller(orders);
    await shop.service.readDueOrders();
    expect(await shop.lines()).toMatchObject([{ order_id: "unnamed", state: "unmapped", detail: "sku-missing" }]);
    orders[0] = { ...sold("unnamed", 30), creationDate: orders[0]!.creationDate };
    await shop.later();
    await shop.service.readDueOrders();
    expect(shop.recorder).toHaveBeenCalledOnce();
    expect(await shop.lines()).toMatchObject([{ order_id: "unnamed", state: "recorded", detail: null }]);
    expect(await shop.attention()).toEqual([]);
  });

  it("says when eBay refuses, waits longer each time, and starts over once it answers", async () => {
    let refuse = true;
    const answers = ebay([sold("late", 30)]);
    const shop = await seller([], async (input) => (refuse ? new Response(null, { status: 403 }) : answers(input)));
    const read = async () =>
      (
        await shop.db.query<{ failures: number; problem: string | null; waits: number }>(
          "SELECT failures,problem,round(extract(epoch FROM due_at-now())/60)::int AS waits FROM channels_ebay_order_reads",
        )
      ).rows[0];
    for (const [failures, waits] of [
      [1, 1],
      [2, 2],
      [3, 4],
    ]) {
      expect(await shop.service.readDueOrders()).toBe(1);
      expect(await read()).toEqual({ failures, problem: "access-denied", waits });
      await shop.db.query("UPDATE channels_ebay_order_reads SET due_at=now()");
    }
    expect(await shop.service.salesStatus(shop.target)).toMatchObject({ problem: "access-denied", readThrough: null });
    // The failure still matters while an ended listing's last sale may be missing, and not after that.
    await endEbayListingSales(shop.db, shop.link);
    expect(await shop.service.salesStatus(shop.target)).toMatchObject({ listings: 0, problem: "access-denied" });
    await shop.db.query("UPDATE channels_ebay_sale_links SET ended_at=now()-interval '31 days'");
    expect(await shop.service.salesStatus(shop.target)).toMatchObject({ listings: 0, problem: null });
    await shop.db.query("UPDATE channels_ebay_sale_links SET ended_at=NULL");
    refuse = false;
    await shop.service.readDueOrders();
    expect(await read()).toMatchObject({ failures: 0, problem: null });
    expect(await shop.lines()).toMatchObject([{ order_id: "late", state: "recorded" }]);
  });

  it("reads nothing without the seller's permission and forgets the orders of a disconnected account", async () => {
    const transport = ebay([sold("kept", 90)]);
    const shop = await seller([], transport);
    const permission = (change: string) =>
      shop.db.query(`UPDATE channels_ebay_seller_bindings SET capabilities=capabilities${change}`);
    await permission("-'orders'");
    expect(await shop.service.readDueOrders()).toBe(0);
    expect(transport).not.toHaveBeenCalled();
    expect(await shop.service.salesStatus(shop.target)).toMatchObject({ access: false, listings: 1 });
    await permission(` || '["orders"]'::jsonb`);
    expect(await shop.service.readDueOrders()).toBe(1);
    expect(await shop.attention()).toHaveLength(1);
    await shop.feed.disconnectChannelConnection(shop.target, context());
    for (const table of [
      "channels_ebay_order_reads",
      "channels_ebay_order_lines",
      "channels_ebay_sale_links",
      "channel_order_attention",
    ])
      expect((await shop.db.query(`SELECT 1 FROM ${table}`)).rows, table).toEqual([]);
    expect(await shop.service.readDueOrders()).toBe(0);
  });
});
