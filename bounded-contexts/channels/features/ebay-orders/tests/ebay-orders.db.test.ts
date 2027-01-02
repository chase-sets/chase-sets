import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { CancelExternalChannelSale, RecordExternalChannelSale } from "@chase-sets/inventory/server";
import { buildChannelConnectionProjectionHandlers } from "../../connections/read-model/projection";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { context, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { readOrderAttention } from "../../connection-attention/read-model/order-contributions";
import { buildChannelConnectionFactsProjectionHandlers } from "../../listing-composition/read-model/facts-projection";
import {
  listHeldChannelPickOrders,
  listReadyChannelPickOrders,
  listUnshippedChannelOrders,
  readReadyChannelPickSales,
} from "../../order-fulfillment-observations/read-model/pick-sales";
import { createSaleEarnings } from "../../sale-earnings/api/runtime";
import { buildTrackingWriteBackProjectionHandlers } from "../../outbound-sync/read-model/tracking-writeback-projection";
import { createEbayOrderRuntime } from "../api/runtime";
import { createEbayCardOrigins } from "../../ebay-card-origins/api/runtime";
import { cardMayGoOnSale, confirmCardStillHere, readMissingCards } from "../../ebay-card-origins/read-model/store";
import { openEbayListingChangesSql } from "../../ebay-publication/read-model/outside-changes";
import { ebayOrderSaleKey } from "../domain/orders";
import { endEbayListingSales, readEbaySalesStatus, startEbayListingSales } from "../read-model/store";
import { ebayOrder } from "./ebay-order-fixtures";

const f = fixture("orders");
const variation = createHash("sha256").update("test").digest("hex");
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
type Order = ReturnType<typeof ebayOrder>;
const sold = (orderId: string, minutes: number, changes: Parameters<typeof ebayOrder>[1] = {}) =>
  ebayOrder(orderId, { creationDate: minutesAgo(minutes).toISOString(), ...changes });

/** eBay's order list, holding whatever `orders` holds when it is asked: by either date, or all not shipped. */
const ebay = (orders: Order[]) =>
  vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const filter = new URL(String(input)).searchParams.get("filter")!;
    const [, from, to] = /\[(.+?)\.\.(.+?)\]/u.exec(filter) ?? [];
    const date = (order: Order) =>
      String((filter.startsWith("lastmodifieddate") && order.lastModifiedDate) || order.creationDate);
    const found = orders.filter((order) =>
      from && to
        ? date(order) >= from && date(order) <= to
        : order.orderFulfillmentStatus !== "FULFILLED" && !order.leftOpenList,
    );
    return Response.json({ total: found.length, orders: found });
  });

/** eBay that also lists the shipments it took, and answers a new one with `status`. */
function shippingEbay(orders: Order[]) {
  const answers = ebay(orders);
  const desk = { status: 201, asked: [] as Record<string, unknown>[], taken: [] as Record<string, unknown>[] };
  const transport: typeof fetch = async (input, init) => {
    if (!String(input).endsWith("/shipping_fulfillment")) return answers(input);
    if (init?.method !== "POST")
      return Response.json({
        fulfillments: desk.taken.map(({ trackingNumber }) => ({ shipmentTrackingNumber: trackingNumber })),
      });
    const shipment = JSON.parse(String(init.body)) as Record<string, unknown>;
    desk.asked.push(shipment);
    if (desk.status === 201) desk.taken.push(shipment);
    return new Response(null, { status: desk.status });
  };
  return { desk, transport };
}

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
  const projections = [buildChannelConnectionProjectionHandlers(db), buildChannelConnectionFactsProjectionHandlers(db)];
  for (const event of await r.eventStore.readStream({ streamId: `channels.connection-${connectionId}` }))
    for (const handlers of projections) await handlers[event.eventType]?.(toTransportEvent(event));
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
    return {
      status: "committed",
      sale: { ...command, appliedQuantity: command.requestedQuantity, refusedQuantity: 0 } as never,
    };
  });
  const canceller = vi.fn<CancelExternalChannelSale>(async () => {});
  const service = createEbayOrderRuntime({
    db,
    eventStore: r.eventStore,
    ebayConnection: r.service,
    channelSaleRecorder: recorder,
    channelSaleCanceller: canceller,
    transport,
  });
  return {
    db,
    feed: r.feed,
    connection: r.service,
    link,
    recorder,
    canceller,
    sales,
    service,
    target,
    /** What Fulfillment was told, in order. */
    told: async () =>
      (
        await db.query<{ type: string; payload: Record<string, unknown> }>(
          `SELECT event_type AS type,payload FROM event_store_events
           WHERE event_type LIKE 'channels.order-fulfillment-observation.%' ORDER BY global_position`,
        )
      ).rows.map(({ type, payload }) => ({ type: type.split(".").at(-1), payload })),
    ready: async () => (await listReadyChannelPickOrders(db, owner)).map((order) => order.externalOrderReference),
    held: async () =>
      (await listHeldChannelPickOrders(db, owner)).map((order) => [order.externalOrderReference, order.reason]),
    unshipped: async () =>
      (await listUnshippedChannelOrders(db, owner)).map((order) => [order.externalOrderReference, order.providerKey]),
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
    /** Fulfillment says the package holding `orderId` left, or that its seller asked to try eBay again. */
    shipped: async (
      orderId: string,
      {
        retry,
        lines = [[`${orderId}-line`, 1]],
      }: { retry?: string; lines?: [lineItemId: string, packed: number][] } = {},
    ) => {
      const handlers = buildTrackingWriteBackProjectionHandlers(db);
      const pkg = {
        packageId: `pkg-${orderId}`,
        batchId: "batch",
        purchaseRecordId: "purchase",
        sellerAccountId: owner,
        packageVersion: 2,
        labelReference: "label",
        trackingIdentifier: "9400 1112",
        carrierName: "USPS",
      };
      const member = {
        recordId: `record-${orderId}`,
        externalOrderReference: orderId,
        connectionId,
        providerKey: "ebay",
        kind: "tracking",
        // Fulfillment names each order in the key, as two orders can leave at once.
        attemptKey: `${retry ?? "first"}:record-${orderId}`,
      };
      const { tenantId } = context();
      if (retry)
        await handlers["fulfillment.channel-package.write-back-retry-queued"]!({
          tenantId,
          data: { ...pkg, ...member, occurredAt: "2026-12-23T09:00:00.000Z" },
        } as never);
      else
        await handlers["fulfillment.channel-package.dispatched"]!({
          tenantId,
          data: {
            ...pkg,
            occurredAt: "2026-12-22T15:00:00.000Z",
            providerMode: "production",
            members: [
              {
                ...member,
                state: "pending",
                lines: lines.map(([lineItemId, packedQuantity]) => ({
                  lineId: ebayOrderSaleKey("sandbox", "binding", { orderId, lineItemId }).orderLineIdentity,
                  packedQuantity,
                })),
              },
            ],
          },
        } as never);
    },
    /** What Fulfillment heard about telling eBay, in order. */
    answers: async () =>
      (
        await db.query<{ answer: unknown[] }>(
          `SELECT jsonb_build_array(payload->>'externalOrderReference',split_part(payload->>'attemptKey',':',1),payload->>'state',payload->>'reason') AS answer
           FROM event_store_events WHERE event_type='channels.tracking-writeback.reported' ORDER BY global_position`,
        )
      ).rows.map(({ answer }) => answer),
    /** Makes every shipment still waiting due now. */
    shipmentsDue: () => db.query("UPDATE channels_ebay_shipments SET due_at=now() WHERE due_at IS NOT NULL"),
    attention: async () =>
      (await readOrderAttention(db, owner, connectionId)).items.map((item) => [
        item.externalOrderReference,
        item.reason,
      ]),
    /** What the seller is asked now, and how many times anything was asked about each order. */
    asked: async () => ({
      now: (await readEbaySalesStatus(db, target))!.toCheck.orders.map((order) => [order.orderId, order.reason]),
      times: (
        await db.query<{ asked: unknown[] }>(
          `SELECT jsonb_build_array(order_reference,sum(generation)) AS asked FROM channel_order_attention
           WHERE connection_id=$1 GROUP BY order_reference ORDER BY order_reference`,
          [connectionId],
        )
      ).rows.map((row) => row.asked),
    }),
  };
}

describe("eBay sales", () => {
  beforeEach(async () => {
    const db = f.db();
    await db.query(
      `TRUNCATE channels_inventory_item_facts,channels_listing_publication_facts,channel_fulfillment_item_facts,
       channel_fulfillment_orders CASCADE`,
    );
    await db.query(
      "INSERT INTO channel_fulfillment_item_facts(item_id,account_id,product_id) VALUES('item-a',$1,'product-a')",
      [owner],
    );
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
      listingId: "listing-a",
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

  it("says at once that an unmanaged card sold that was added from a listing, and keeps nothing else of its order", async () => {
    const line = { legacyItemId: "999" };
    const shop = await seller([
      sold("elsewhere", 30, { line }),
      sold("called-off", 20, { line: { legacyItemId: "998" }, cancelStatus: { cancelState: "CANCELED" } }),
    ]);
    await shop.db.query(
      `INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at)
       SELECT account_id,'item-'||listing,binding_id,listing,now() FROM channels_ebay_seller_bindings,
         unnest(ARRAY['999','998','997']) listing`,
    );
    expect(await shop.service.readDueOrders()).toBe(1);
    const { rows } = await shop.db.query(
      "SELECT external_listing_id AS listing FROM channels_ebay_card_origins WHERE missing_at IS NOT NULL",
    );
    expect(rows).toEqual([{ listing: "999" }]);
    expect(await shop.lines()).toEqual([]);
    expect(shop.recorder).not.toHaveBeenCalled();
  });

  it("keeps what each order came to, and shows what it earned until it is cancelled", async () => {
    const usd = (value: string) => ({ value, currency: "USD" });
    const priced = (orderId: string, minutes: number, changes: Parameters<typeof ebayOrder>[1] = {}) =>
      sold(orderId, minutes, {
        pricingSummary: { priceSubtotal: usd("15.00"), deliveryCost: usd("4.50"), total: usd("19.50") },
        totalMarketplaceFee: usd("2.58"),
        ...changes,
      });
    const orders = [
      priced("whole", 20),
      priced("mixed", 30),
      priced("gone", 40),
      priced("elsewhere", 30, { line: { legacyItemId: "999" } }),
    ];
    // A second line of this order sold stock that is not managed here.
    const [line] = orders[1]!.lineItems as Record<string, unknown>[];
    orders[1]!.lineItems = [line, { ...line, lineItemId: "other", legacyItemId: "999" }];
    const shop = await seller(orders);
    shop.recorder.mockImplementation(async (command) => ({
      status: "committed",
      sale: {
        ...command,
        appliedQuantity: command.requestedQuantity,
        refusedQuantity: 0,
        inventoryAdjustmentEventId: "evt-1",
      } as never,
    }));
    const labels = new Map<string, "none">();
    const earnings = createSaleEarnings(
      shop.db,
      {
        readSoldStockCosts: async () => new Map([["evt-1", { cents: "700", estimated: false }]]),
        readOrderPostage: async ({ orders: asked }) =>
          asked.map(({ externalOrderReference }) => labels.get(externalOrderReference) ?? 501),
      },
      { read: async () => 78 },
    );
    const read = (accountId = owner) => earnings.read({ tenantId: context().tenantId, accountId, days: 30, offset: 0 });
    await shop.service.readDueOrders();
    const whole = { channel: "ebay", orderNumber: "whole", gross: "19.50", fees: "2.58", missing: [] };
    const mixed = { channel: "ebay", orderNumber: "mixed", quantity: 2, cost: null, missing: ["cost"] };
    expect(await read()).toMatchObject({
      orderCount: 3,
      completeCount: 2,
      items: [{ ...whole, earned: "4.91", estimated: false }, mixed, { orderNumber: "gone" }],
    });
    expect(await read("acc_other")).toMatchObject({ orderCount: 0 });

    // Each order is read again, and a refund or cancellation since then counts.
    orders[0]!.paymentSummary = { refunds: [{ amount: usd("4.50"), refundStatus: "REFUNDED" }] };
    orders[2]!.cancelStatus = { cancelState: "CANCELED" };
    await shop.later();
    await shop.service.readDueOrders();
    expect((await read()).items).toMatchObject([{ ...whole, refund: "4.50", earned: "0.41", estimated: true }, mixed]);

    // Without a label from here, a stamped letter counts only once eBay says the order was sent.
    labels.set("whole", "none");
    expect((await read()).items[0]).toMatchObject({ postage: null, stamped: false, missing: ["postage"] });
    orders[0]!.orderFulfillmentStatus = "FULFILLED";
    await shop.later();
    await shop.service.readDueOrders();
    expect(await read()).toMatchObject({ stampCost: "0.78", stampCount: 1 });
    expect((await read()).items[0]).toMatchObject({ postage: "0.78", stamped: true, missing: [], earned: "4.64" });
  });

  it("finds a refund made long after the sale in the daily read", async () => {
    const daysAgo = (days: number) => minutesAgo(days * 24 * 60);
    const order = sold("late-refund", 45 * 24 * 60);
    const shop = await seller([order]);
    await shop.db.query("UPDATE channels_ebay_sale_links SET counted_from=$1,sales_from=$1", [daysAgo(50)]);
    const refund = async () =>
      (
        await shop.db.query<{ refund: number }>(
          "SELECT (order_totals->>'refund')::int AS refund FROM channels_ebay_order_lines WHERE order_id='late-refund'",
        )
      ).rows;
    await shop.service.readDueOrders();
    expect(await refund()).toEqual([{ refund: 0 }]);

    const amount = { value: "4.50", currency: "USD" };
    order.paymentSummary = { refunds: [{ refundId: "r-1", amount, refundStatus: "REFUNDED" }] };
    order.lastModifiedDate = daysAgo(3).toISOString();
    await shop.db.query(
      "UPDATE channels_ebay_order_reads SET due_at=now(),read_through=now(),recheck_started_at=now()-interval '1 day'",
    );
    await shop.service.readDueOrders();
    expect(await refund()).toEqual([{ refund: 450 }]);
    expect(shop.recorder).toHaveBeenCalledOnce();
  });

  it("hands a paid order to shipping once, without the buyer's address, until eBay has it shipped", async () => {
    const order = sold("to-ship", 30);
    const orders = [order, sold("elsewhere", 30, { line: { legacyItemId: "999" } })];
    const shop = await seller(orders);
    await shop.service.readDueOrders();
    const told = await shop.told();
    expect(told).toMatchObject([
      {
        type: "accepted",
        payload: {
          accountId: owner,
          connectionId: shop.target.connectionId,
          providerKey: "ebay",
          externalOrderReference: "to-ship",
          status: "active",
          orderedAt: order.creationDate,
          shippingOption: "standard",
          shipTo: null,
          label: "tracked",
          productAmount: "15.00",
          shippingAmount: "0.00",
          currencyCode: "USD",
          lines: [
            {
              inventoryItemId: "item-a",
              storageLocationId: "storage-1",
              catalogItemId: "printing",
              productId: "product-a",
              itemTitle: "Dragonite",
              quantity: 1,
              unitPriceAmount: "15.00",
            },
          ],
        },
      },
    ]);
    expect(JSON.stringify(told)).not.toMatch(/buyer|Synthetic|Austin|y\.test|555-0100/u);
    expect(await shop.ready()).toEqual(["to-ship"]);
    expect(await shop.held()).toEqual([]);
    const { connectionId, externalOrderReference, lines } = told[0]!.payload as {
      connectionId: string;
      externalOrderReference: string;
      lines: Parameters<typeof readReadyChannelPickSales>[2];
    };
    const asked = { ...lines[0]!, connectionId, externalOrderReference };
    expect(
      await readReadyChannelPickSales(shop.db, owner, [
        asked,
        { ...asked, quantity: 2 },
        { ...asked, storageLocationId: "x" },
      ]),
    ).toEqual([{ sku: "", refusedQuantity: 0 }, null, null]);
    // Another seller sees neither the order nor its sale.
    expect(await listReadyChannelPickOrders(shop.db, "acc_other")).toEqual([]);
    expect(await readReadyChannelPickSales(shop.db, "acc_other", [asked])).toEqual([null]);

    await shop.later();
    await shop.service.readDueOrders();
    expect(await shop.told()).toHaveLength(1);
    orders[0] = { ...order, orderFulfillmentStatus: "FULFILLED" };
    await shop.later();
    await shop.service.readDueOrders();
    expect(await shop.ready()).toEqual([]);
    expect(await shop.told()).toHaveLength(1);
  });

  it("tells shipping when an order it holds is cancelled, and stops offering it", async () => {
    const orders = [sold("changed-mind", 30)];
    const shop = await seller(orders);
    await shop.service.readDueOrders();
    expect(await shop.ready()).toEqual(["changed-mind"]);
    orders[0] = { ...orders[0]!, cancelStatus: { cancelState: "IN_PROGRESS" } };
    await shop.later();
    await shop.service.readDueOrders();
    expect(await shop.ready()).toEqual([]);
    expect(await shop.held()).toEqual([["changed-mind", "cancel-requested"]]);
    expect(await shop.unshipped()).toEqual([["changed-mind", "ebay"]]);
    orders[0] = { ...orders[0]!, cancelStatus: { cancelState: "CANCELED" } };
    await shop.later();
    await shop.service.readDueOrders();
    await shop.later();
    await shop.service.readDueOrders();
    expect(await shop.held()).toEqual([]);
    expect(await shop.unshipped()).toEqual([]);
    expect((await shop.told()).map(({ type, payload }) => [type, payload.status])).toEqual([
      ["accepted", "active"],
      ["status-changed", "cancelled"],
    ]);
  });

  it("says why an order cannot be prepared here, and hands it over once it can", async () => {
    const mixed = sold("mixed", 30);
    const lineItems = mixed.lineItems as Record<string, unknown>[];
    const orders = [
      { ...mixed, lineItems: [...lineItems, { ...lineItems[0]!, lineItemId: "mixed-other", legacyItemId: "999" }] },
      sold("unnamed", 25, { line: { sku: undefined } }),
      sold("nameless", 20),
    ];
    const shop = await seller(orders);
    await shop.db.query("UPDATE channels_listing_publication_facts SET item_title=NULL");
    await shop.service.readDueOrders();
    expect(await shop.held()).toEqual([
      ["mixed", "on-ebay"],
      ["unnamed", "check-sale"],
    ]);
    // Its item's name has not arrived yet, so it only waits.
    expect(await shop.ready()).toEqual([]);
    // None of them has shipped, whatever each waits for.
    expect(await shop.unshipped()).toEqual([
      ["mixed", "ebay"],
      ["nameless", "ebay"],
      ["unnamed", "ebay"],
    ]);
    await shop.db.query("UPDATE channels_listing_publication_facts SET item_title='Dragonite'");
    await shop.later();
    await shop.service.readDueOrders();
    expect(await shop.ready()).toEqual(["nameless"]);
    expect((await shop.told()).map(({ payload }) => payload.externalOrderReference)).toEqual(["nameless"]);
  });

  it("keeps reading sales when only the list of orders to ship is refused", async () => {
    const answers = ebay([sold("sale", 30)]);
    const shop = await seller([], async (input) =>
      String(input).includes("orderfulfillmentstatus") ? new Response(null, { status: 500 }) : answers(input),
    );
    await shop.service.readDueOrders();
    expect(await shop.lines()).toMatchObject([{ order_id: "sale", state: "recorded" }]);
    expect(await shop.ready()).toEqual([]);
    const { rows } = await shop.db.query<{ problem: string; reached: boolean }>(
      "SELECT problem,read_through>now()-interval '1 minute' AS reached FROM channels_ebay_order_reads",
    );
    expect(rows).toEqual([{ problem: "unavailable", reached: true }]);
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

  describe("for a card added from its eBay listing", () => {
    const daysAgo = (days: number) => minutesAgo(days * 24 * 60);
    /** Adds "Umbreon" from listing 456, which is not managed. Its draft here was never published. */
    async function addCard(shop: Awaited<ReturnType<typeof seller>>, addedAt: Date, quantity = 1, listing = "456") {
      const { connectionId } = shop.target;
      await shop.db.query(
        `INSERT INTO channels_ebay_listing_stock(connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
         storage_location_id,status,item_id,draft_id,position,asked_at,updated_at)
         VALUES($1,$2,$3,'{}','umbreon','psa-10','storage-1','added','item-b','listing-b',0,$4,$4)`,
        [connectionId, listing, owner, addedAt],
      );
      await shop.db.query(
        "INSERT INTO channel_fulfillment_item_facts(item_id,account_id,product_id) VALUES('item-b',$1,'product-b')",
        [owner],
      );
      await shop.db.query(
        `INSERT INTO channels_inventory_item_facts
         (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
         VALUES ('item-b',$1,'umbreon','storage-1',$2,now(),1)`,
        [owner, quantity],
      );
      await shop.db.query(
        `INSERT INTO channels_listing_publication_facts
         (listing_id,account_id,inventory_item_id,catalog_item_id,quantity_cap,selected_options,selected_option_key,listing_status,item_title,updated_at,listing_stream_version)
         VALUES ('listing-b',$1,'item-b','umbreon',1,'[]','','draft','Umbreon',now(),1)`,
        [owner],
      );
    }
    /** As if the seller's orders are read up to now, and today's re-read of the last month is over. */
    const readUpToNow = (shop: Awaited<ReturnType<typeof seller>>) =>
      shop.db.query(
        `UPDATE channels_ebay_order_reads SET read_through=now()-interval '10 minutes',recheck_started_at=now()-interval '1 hour'
         WHERE connection_id=$1`,
        [shop.target.connectionId],
      );
    const card = (orderId: string, minutes: number, changes: Parameters<typeof ebayOrder>[1] = {}) =>
      sold(orderId, minutes, { ...changes, line: { legacyItemId: "456", sku: undefined, ...changes.line } });
    const answer = (orderId: string, outcome: string) => ({ orderId, lineItemId: `${orderId}-line`, outcome });

    it("records its sale without a SKU and hands the order to shipping once, and manages nothing", async () => {
      const orders = [card("card", 10)];
      const shop = await seller(orders);
      await addCard(shop, minutesAgo(20));
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(shop.recorder.mock.calls[0]![0]).toMatchObject({
        inventoryItemId: "item-b",
        listingId: "listing-b",
        storageLocationId: "storage-1",
        requestedQuantity: 1,
        unitPriceAmount: "15.00",
      });
      expect(await shop.ready()).toEqual(["card"]);
      expect(await shop.told()).toMatchObject([
        { type: "accepted", payload: { lines: [{ inventoryItemId: "item-b", itemTitle: "Umbreon" }] } },
      ]);
      // Only Dragonite's listing is managed.
      expect((await shop.service.salesStatus(shop.target))!.listings).toBe(1);
      const { rows } = await shop.db.query(
        "SELECT variation,ended_at IS NOT NULL AS ended FROM channels_ebay_sale_links WHERE external_listing_id='456'",
      );
      expect(rows).toEqual([{ variation: "added", ended: true }]);
      // Sold out here and named by a SKU since: still the same sale.
      await shop.db.query("UPDATE channels_inventory_item_facts SET total_quantity=0 WHERE item_id='item-b'");
      orders[0] = { ...card("card", 10, { line: { sku: "label" } }), creationDate: orders[0]!.creationDate };
      await shop.later();
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(await shop.lines()).toEqual([{ order_id: "card", state: "recorded", detail: null, cancelled: false }]);
      expect(await shop.told()).toHaveLength(1);
    });

    it.each([
      ["it is out of stock already", 0, 20],
      ["more copies are in stock", 2, 20],
      ["it sold shortly before it was added", 1, 5],
    ])("asks first when %s, and ships the order if the seller says so", async (_, quantity, addedMinutes) => {
      const shop = await seller([card("card", 10)]);
      await addCard(shop, minutesAgo(addedMinutes), quantity);
      await shop.service.readDueOrders();
      expect(shop.recorder).not.toHaveBeenCalled();
      expect((await shop.service.salesStatus(shop.target))!.toCheck.orders).toMatchObject([
        { orderId: "card", title: "Umbreon", inventoryItemId: "item-b", reason: "in-check" },
      ]);
      expect(await shop.ready()).toEqual([]);
      await shop.service.answerOrder(shop.target, answer("card", "record"));
      await shop.later();
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(await shop.ready()).toEqual(["card"]);
    });

    it("leaves the order to eBay when the seller already counted it", async () => {
      const shop = await seller([card("card", 10)]);
      await addCard(shop, minutesAgo(20), 0);
      await shop.service.readDueOrders();
      await shop.service.answerOrder(shop.target, answer("card", "handled"));
      await shop.later();
      await shop.service.readDueOrders();
      expect(shop.recorder).not.toHaveBeenCalled();
      expect(await shop.ready()).toEqual([]);
      expect(await shop.attention()).toEqual([]);
    });

    it("ignores a cancelled order and one from long before the card was added", async () => {
      const shop = await seller([
        card("cancelled", 10, { cancelStatus: { cancelState: "CANCELED" } }),
        card("old", 60 * 30),
      ]);
      await addCard(shop, minutesAgo(20));
      for (let read = 0; read < 3; read += 1) await shop.service.readDueOrders();
      expect(await shop.lines()).toEqual([]);
      expect(shop.recorder).not.toHaveBeenCalled();
    });

    it("waits for the card's stock to be known here", async () => {
      const shop = await seller([card("card", 10)]);
      await addCard(shop, minutesAgo(20));
      await shop.db.query("UPDATE channels_inventory_item_facts SET item_id='item-c' WHERE item_id='item-b'");
      await shop.service.readDueOrders();
      expect(await shop.lines()).toEqual([]);
      await shop.db.query("UPDATE channels_inventory_item_facts SET item_id='item-b' WHERE item_id='item-c'");
      await shop.later();
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
    });

    it("counts an order once that one re-read finds by both its dates", async () => {
      const shop = await seller([card("card", 2.5 * 24 * 60)]);
      await addCard(shop, daysAgo(4), 2);
      await readUpToNow(shop);
      await shop.service.readDueOrders();
      // Two copies are here and one was sold, so the seller is asked.
      expect(shop.recorder).not.toHaveBeenCalled();
      expect(await shop.attention()).toEqual([["card", "ebay-order-in-check-interval"]]);
    });

    it.each([
      ["long before", 5.5, ["card"]],
      ["shortly before", 4.5, ["card", "earlier"]],
    ])("does not count a sale from %s the card was added as one of its copies", async (_, earlier, asked) => {
      const changed = { lastModifiedDate: daysAgo(2.5).toISOString() };
      const shop = await seller([card("earlier", earlier * 24 * 60, changed), card("card", 2.5 * 24 * 60)]);
      await addCard(shop, daysAgo(4), 2);
      await readUpToNow(shop);
      await shop.service.readDueOrders();
      expect(shop.recorder).not.toHaveBeenCalled();
      expect((await shop.attention()).map(([orderId]) => orderId).sort()).toEqual(asked);
    });

    it("decides about a later sale by the stock there is then", async () => {
      const orders = [card("first", 50)];
      const shop = await seller(orders);
      await addCard(shop, minutesAgo(60));
      const stock = (quantity: number) =>
        shop.db.query("UPDATE channels_inventory_item_facts SET total_quantity=$1 WHERE item_id='item-b'", [quantity]);
      const sell = async (order: Order, left: number) => {
        orders.push(order);
        await stock(left);
        await shop.later();
        await shop.service.readDueOrders();
      };
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledTimes(1);
      // None left. Then the stock fits, but the seller has not answered yet, and a new price does not answer for them.
      await sell(card("second", 40), 0);
      const line = { legacyItemId: "456", sku: undefined, lineItemCost: { value: "16.00", currency: "USD" } };
      orders[1] = { ...card("second", 40, { line }), creationDate: orders[1]!.creationDate };
      await sell(card("third", 30), 2);
      expect(shop.recorder).toHaveBeenCalledTimes(1);
      // Both are answered, and the last copy sells.
      await shop.service.answerOrder(shop.target, answer("second", "handled"));
      await shop.service.answerOrder(shop.target, answer("third", "handled"));
      await sell(card("fourth", 20), 1);
      expect(shop.recorder).toHaveBeenCalledTimes(2);
      expect(await shop.lines()).toMatchObject([
        { order_id: "first", state: "recorded" },
        { order_id: "fourth", state: "recorded" },
        { order_id: "second", state: "in-check" },
        { order_id: "third", state: "in-check" },
      ]);
    });

    it("drops an open sale once the seller manages the listing with a count that includes it", async () => {
      const shop = await seller([card("card", 10)]);
      await addCard(shop, minutesAgo(20), 0);
      await shop.service.readDueOrders();
      expect(await shop.attention()).toHaveLength(1);
      const from = minutesAgo(5);
      const link = { externalListingId: "456", variation, listingId: "listing-b", inventoryItemId: "item-b" };
      await startEbayListingSales(
        shop.db,
        { ...shop.target, ...link, countedFrom: from, salesFrom: from, soldBefore: 1 },
        new Date().toISOString(),
      );
      expect(await shop.lines()).toEqual([]);
      expect(await shop.attention()).toEqual([]);
      // The order still has no SKU when it is read again.
      await shop.later();
      await shop.service.readDueOrders();
      expect(await shop.lines()).toEqual([]);
      expect(shop.recorder).not.toHaveBeenCalled();
    });

    it.each([1, 2])(
      "is not managed because of its order, which is asked about first, with %i in stock",
      async (stock) => {
        const shop = await seller([card("card", 10)]);
        await addCard(shop, minutesAgo(20), stock);
        await shop.db.query(
          `INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at)
         SELECT account_id,'item-b',binding_id,'456',now()-interval '20 minutes' FROM channels_ebay_seller_bindings`,
        );
        const missing = async () => (await readMissingCards(shop.db, owner)).cards.map(({ itemId }) => itemId);
        // The seller's page is open from when a check missed the listing, after the sale and before its order was read.
        await shop.db.query("UPDATE channels_ebay_card_origins SET missing_at=now()");
        const [shown] = (await readMissingCards(shop.db, owner)).cards;
        await shop.service.readDueOrders();
        expect(shop.recorder).toHaveBeenCalledTimes(stock === 1 ? 1 : 0);
        expect(await cardMayGoOnSale(shop.db, owner, "item-b")).toBe(false);
        if (stock === 1) return;
        expect(await missing()).toEqual([]);
        expect(await confirmCardStillHere(shop.db, owner, shown!)).toBe(false);
        // The seller counted the sale, so what became of the copy that is left is the next question.
        await shop.service.answerOrder(shop.target, answer("card", "handled"));
        expect(await missing()).toEqual(["item-b"]);
        expect(await confirmCardStillHere(shop.db, owner, shown!)).toBe(true);
      },
    );

    it("never says that its eBay listing ended", async () => {
      const shop = await seller([card("card", 10)]);
      await addCard(shop, minutesAgo(20));
      await shop.db.query(
        "UPDATE channels_listing_publication_facts SET listing_status='active' WHERE listing_id='listing-b'",
      );
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect((await shop.db.query(openEbayListingChangesSql("$1"), [owner])).rows).toEqual([]);
    });

    it("finds an order from before this was known at once, and only once more", async () => {
      const transport = ebay([card("card", 2.5 * 24 * 60)]);
      const shop = await seller([], transport);
      await addCard(shop, daysAgo(4));
      await readUpToNow(shop);
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(await shop.service.readDueOrders()).toBe(0);
      transport.mockClear();
      await shop.later();
      await shop.service.readDueOrders();
      // The new orders and the ones to ship, without the last month.
      expect(transport).toHaveBeenCalledTimes(2);
      expect(await shop.ready()).toEqual(["card"]);
    });

    it("reads orders for a seller who never had a listing managed here, once they let Chase Sets", async () => {
      const shop = await seller([card("card", 10)]);
      // Nothing but the added card ties this seller to eBay.
      await shop.db.query("DELETE FROM channels_ebay_sale_links");
      await shop.db.query("DELETE FROM channels_ebay_order_reads");
      await addCard(shop, minutesAgo(20));
      const permission = (change: string) =>
        shop.db.query(`UPDATE channels_ebay_seller_bindings SET capabilities=capabilities${change}`);
      const work = async () => {
        await createEbayCardOrigins({
          db: shop.db,
          ebayConnection: shop.connection,
          marketplaceClamp: { kind: "not-mounted" },
          context,
        }).processCardOrigins();
        return shop.service.readDueOrders();
      };
      await permission("-'orders'");
      expect(await work()).toBe(0);
      await permission(` || '["orders"]'::jsonb`);
      expect(await work()).toBeGreaterThan(0);
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(shop.recorder.mock.calls[0]![0]).toMatchObject({ inventoryItemId: "item-b" });
      expect((await readMissingCards(shop.db, owner)).total).toBe(1);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await shop.feed.disconnectChannelConnection(shop.target, context());
      warn.mockRestore();
      expect(await work()).toBe(0);
      expect((await shop.db.query("SELECT 1 FROM channels_ebay_order_reads")).rows).toEqual([]);
    });

    it("goes by the SKU once the listing is managed", async () => {
      const shop = await seller([sold("managed", 30), sold("unlabelled", 30, { line: { sku: undefined } })]);
      await addCard(shop, minutesAgo(200), 1, "123");
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(shop.recorder.mock.calls[0]![0]).toMatchObject({ inventoryItemId: "item-a" });
      expect(await shop.lines()).toMatchObject([
        { order_id: "managed", state: "recorded" },
        { order_id: "unlabelled", state: "unmapped", detail: "sku-missing" },
      ]);
    });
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

  describe("tells Inventory when eBay cancels", () => {
    const cancelStatus = { cancelState: "CANCELED" };
    async function shopWith(...orders: Order[]) {
      const shop = await seller(orders);
      return {
        ...shop,
        orders,
        pass: async () => {
          await shop.later();
          await shop.service.readDueOrders();
        },
        told: () =>
          shop.canceller.mock.calls.map(([{ accountId, saleKey }]) => [
            accountId,
            (JSON.parse(saleKey.orderLineIdentity) as string[])[1],
          ]),
      };
    }

    it("a recorded sale once, under the key it was recorded with, and never one it did not record", async () => {
      const shop = await shopWith(sold("kept", 40), sold("gone", 30));
      await shop.service.readDueOrders();
      expect(shop.canceller).not.toHaveBeenCalled();
      shop.orders[1] = { ...shop.orders[1]!, cancelStatus };
      shop.orders.push(sold("never", 20, { cancelStatus }));
      await shop.pass();
      expect(shop.told()).toEqual([[owner, "gone"]]);
      expect(shop.sales).toContain(JSON.stringify(shop.canceller.mock.calls[0]![0].saleKey));
      await shop.pass();
      expect(shop.canceller).toHaveBeenCalledOnce();
    });

    it("again after Inventory could not be reached, without holding back another sale or the next read", async () => {
      const shop = await shopWith(sold("first", 40), sold("second", 30));
      await shop.service.readDueOrders();
      for (const index of [0, 1]) shop.orders[index] = { ...shop.orders[index]!, cancelStatus };
      shop.canceller.mockRejectedValueOnce(new Error("inventory away"));
      await shop.later();
      await expect(shop.service.readDueOrders()).rejects.toThrow("inventory away");
      expect(shop.told()).toEqual([
        [owner, "first"],
        [owner, "second"],
      ]);
      await shop.pass();
      expect(shop.told().slice(2)).toEqual([[owner, "first"]]);
      await shop.pass();
      expect(shop.canceller).toHaveBeenCalledTimes(3);
    });

    it("after the sale, when it was cancelled while the sale was being recorded", async () => {
      const shop = await shopWith(sold("quick", 30));
      shop.recorder.mockRejectedValueOnce(new Error("stopped"));
      await expect(shop.service.readDueOrders()).rejects.toThrow("stopped");
      expect(await shop.lines()).toMatchObject([{ state: "recording", cancelled: false }]);
      shop.orders[0] = { ...shop.orders[0]!, cancelStatus };
      shop.recorder.mockRejectedValueOnce(new Error("stopped again"));
      await shop.later();
      await expect(shop.service.readDueOrders()).rejects.toThrow("stopped again");
      expect(shop.canceller).not.toHaveBeenCalled();
      await shop.pass();
      expect(await shop.lines()).toMatchObject([{ state: "recorded", cancelled: true }]);
      expect(shop.told()).toEqual([[owner, "quick"]]);
      expect(shop.recorder.mock.invocationCallOrder.at(-1)).toBeLessThan(shop.canceller.mock.invocationCallOrder[0]!);
    });

    it("even after the seller answered, but not about a sale cancelled before this was noted", async () => {
      const shop = await shopWith(sold("before", 40), sold("answered", 30));
      await shop.service.readDueOrders();
      // An earlier release read this cancellation.
      await shop.db.query("UPDATE channels_ebay_order_lines SET cancelled=true WHERE order_id='before'");
      for (const index of [0, 1]) shop.orders[index] = { ...shop.orders[index]!, cancelStatus };
      shop.canceller.mockRejectedValueOnce(new Error("inventory away"));
      await shop.later();
      await expect(shop.service.readDueOrders()).rejects.toThrow("inventory away");
      await shop.service.answerOrder(shop.target, {
        orderId: "answered",
        lineItemId: "answered-line",
        outcome: "handled",
      });
      await shop.pass();
      expect(shop.told()).toEqual([
        [owner, "answered"],
        [owner, "answered"],
      ]);
    });
  });

  describe("when the buyer is refunded", () => {
    const usd = (value: string) => ({ value, currency: "USD" });
    const inFull = { orderPaymentStatus: "FULLY_REFUNDED" };
    const canceled = { cancelStatus: { cancelState: "CANCELED" } };
    const inPart = (amount: string) => ({
      orderPaymentStatus: "PARTIALLY_REFUNDED",
      paymentSummary: { refunds: [{ refundId: "r-1", amount: usd(amount), refundStatus: "REFUNDED" }] },
    });
    /** One recorded sale, with what eBay says of it from then on. */
    async function recorded(orderId: string) {
      const orders = [sold(orderId, 30)];
      const shop = await seller(orders);
      await shop.service.readDueOrders();
      const read = async () => {
        await shop.later();
        await shop.service.readDueOrders();
      };
      return {
        ...shop,
        orders,
        read,
        says: async (changes: Record<string, unknown>) => {
          orders[0] = { ...orders[0]!, ...changes };
          await read();
        },
        done: () =>
          shop.service.answerOrder(shop.target, { orderId, lineItemId: `${orderId}-line`, outcome: "handled" }),
      };
    }

    it("asks once what to do with the stock of a sale refunded in full, and puts nothing back itself", async () => {
      const shop = await recorded("returned");
      await shop.says({ ...inFull, orderFulfillmentStatus: "FULFILLED" });
      const once = { now: [["returned", "refunded"]], times: [["returned", 1]] };
      expect(await shop.asked()).toEqual(once);
      expect(await shop.attention()).toEqual([["returned", "ebay-order-refunded"]]);
      expect((await shop.service.salesStatus(shop.target))?.toCheck.orders).toMatchObject([
        { title: "Dragonite", inventoryItemId: "item-a", quantity: 1 },
      ]);
      await shop.read();
      expect(await shop.asked()).toEqual(once);
      expect((await shop.done())?.toCheck.count).toBe(0);
      // Neither the same refund nor another count of what was refunded asks again.
      await shop.read();
      const [line] = shop.orders[0]!.lineItems as Record<string, unknown>[];
      await shop.says({ lineItems: [{ ...line, quantity: 2 }] });
      expect(await shop.asked()).toEqual({ now: [], times: [["returned", 1]] });
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(await shop.lines()).toMatchObject([{ state: "recorded", cancelled: false }]);
    });

    it("asks once about an order both refunded and cancelled, whichever comes first", async () => {
      const refundedFirst = await recorded("refund-first");
      await refundedFirst.says(inFull);
      await refundedFirst.says(canceled);
      expect(await refundedFirst.asked()).toEqual({
        now: [["refund-first", "refunded"]],
        times: [["refund-first", 1]],
      });
      expect(await refundedFirst.lines()).toMatchObject([{ cancelled: true }]);
    });

    it("does not ask about a cancellation once the refund was answered", async () => {
      const shop = await recorded("answered");
      await shop.says(inFull);
      await shop.done();
      await shop.says(canceled);
      await shop.read();
      expect(await shop.asked()).toEqual({ now: [], times: [["answered", 1]] });
      expect(await shop.lines()).toMatchObject([{ cancelled: true }]);
    });

    it("does not ask about the refund of an order already cancelled", async () => {
      const shop = await recorded("cancel-first");
      await shop.says(canceled);
      await shop.says(inFull);
      expect(await shop.asked()).toEqual({ now: [["cancel-first", "cancelled"]], times: [["cancel-first", 1]] });
      await shop.done();
      await shop.read();
      expect(await shop.asked()).toEqual({ now: [], times: [["cancel-first", 1]] });
    });

    it("asks nothing about a refund in part, and still offers the order to pack", async () => {
      const shop = await recorded("kept");
      await shop.says(inPart("5.00"));
      expect(await shop.asked()).toEqual({ now: [], times: [] });
      expect(await shop.ready()).toEqual(["kept"]);
    });

    it("records a sale first seen after its refund, and then asks", async () => {
      const shop = await seller([sold("quick", 30, inFull)]);
      await shop.service.readDueOrders();
      const once = { now: [["quick", "refunded"]], times: [["quick", 1]] };
      expect(await shop.asked()).toEqual(once);
      await shop.later();
      await shop.service.readDueOrders();
      expect(shop.recorder).toHaveBeenCalledOnce();
      expect(await shop.asked()).toEqual(once);
    });

    /** What eBay says of an order whose one card, not its delivery, was refunded. */
    const lineRefund = (order: Order, refund: Record<string, unknown>) => ({
      orderPaymentStatus: "PARTIALLY_REFUNDED",
      paymentSummary: { refunds: [] },
      lineItems: [
        {
          ...(order.lineItems as Record<string, unknown>[])[0],
          refunds: [{ refundId: "r-1", amount: usd("15.00"), ...refund }],
        },
      ],
    });
    const issued = { refundDate: "2026-12-21T10:00:00.000Z" };

    it("asks once about a refund that arrives while the sale is being recorded", async () => {
      const orders = [sold("midway", 30)];
      const shop = await seller(orders);
      const record = shop.recorder.getMockImplementation()!;
      shop.recorder.mockImplementationOnce(async (command) => {
        await record(command);
        throw new Error("connection lost");
      });
      await expect(shop.service.readDueOrders()).rejects.toThrow("connection lost");
      expect(await shop.lines()).toMatchObject([{ state: "recording" }]);
      orders[0] = { ...orders[0]!, ...lineRefund(orders[0]!, issued) };
      const once = { now: [["midway", "refunded"]], times: [["midway", 1]] };
      for (let pass = 0; pass < 2; pass++) {
        await shop.later();
        await shop.service.readDueOrders();
        expect(await shop.lines()).toMatchObject([{ state: "recorded" }]);
        expect(await shop.held()).toEqual([["midway", "check-sale"]]);
        expect(await shop.asked()).toEqual(once);
      }
      expect(shop.sales.size).toBe(1);
      await shop.service.answerOrder(shop.target, {
        orderId: "midway",
        lineItemId: "midway-line",
        outcome: "handled",
      });
      await shop.later();
      await shop.service.readDueOrders();
      expect(await shop.asked()).toEqual({ now: [], times: [["midway", 1]] });
    });

    const undone: [string, (order: Order) => Record<string, unknown>][] = [
      ["failed", (order) => lineRefund(order, { ...issued, refundStatus: "FAILED" })],
      [
        "is no longer listed",
        (order) => ({ ...lineRefund(order, {}), orderPaymentStatus: "PAID", lineItems: order.lineItems }),
      ],
    ];
    it.each(undone)(
      "offers an order to pack again when its refund %s before the seller answers",
      async (_name, now) => {
        const shop = await recorded("bounced");
        const order = shop.orders[0]!;
        await shop.says(lineRefund(order, issued));
        expect(await shop.held()).toEqual([["bounced", "check-sale"]]);
        // A read that cannot be understood changes nothing.
        await shop.says({ ...lineRefund(order, issued), paymentSummary: { refunds: "?" } });
        expect(await shop.asked()).toEqual({ now: [["bounced", "refunded"]], times: [["bounced", 1]] });
        await shop.says(now(order));
        expect(await shop.asked()).toEqual({ now: [], times: [["bounced", 1]] });
        expect(await shop.attention()).toEqual([]);
        expect(await shop.ready()).toEqual(["bounced"]);
      },
    );

    it.each(undone)("asks once more when a refund %s after the seller answered", async (_name, now) => {
      const shop = await recorded("bounced");
      const order = shop.orders[0]!;
      await shop.says(lineRefund(order, issued));
      await shop.done();
      await shop.says(now(order));
      expect((await shop.asked()).now).toEqual([["bounced", "quantity-changed"]]);
      expect(await shop.ready()).toEqual([]);
      await shop.done();
      await shop.read();
      expect((await shop.asked()).now).toEqual([]);
      expect(shop.recorder).toHaveBeenCalledOnce();
    });

    it("asks about an order that shipping gave up for a refund that did not go through", async () => {
      const shop = await recorded("given-up");
      await shop.says(inFull);
      await shop.says({ orderPaymentStatus: "PAID" });
      expect((await shop.asked()).now).toEqual([["given-up", "quantity-changed"]]);
      expect(await shop.ready()).toEqual([]);
      expect((await shop.told()).map(({ payload }) => payload.status)).toEqual(["active", "refunded"]);
    });

    it("asks once about an older order given up for a refund that failed before its daily read", async () => {
      const orders = [sold("older", 2 * 24 * 60)];
      const shop = await seller(orders);
      await shop.db.query("UPDATE channels_ebay_sale_links SET counted_from=$1,sales_from=$1", [minutesAgo(60 * 60)]);
      const daily = async () => {
        await shop.db.query(
          "UPDATE channels_ebay_order_reads SET due_at=now(),read_through=now(),recheck_started_at=now()-interval '1 day'",
        );
        await shop.service.readDueOrders();
      };
      const statuses = async () => (await shop.told()).map(({ payload }) => payload.status);
      await shop.service.readDueOrders();
      expect(await shop.lines()).toMatchObject([{ state: "recorded", detail: null }]);
      orders[0] = { ...orders[0]!, ...inFull };
      await shop.later();
      await shop.service.readDueOrders();
      // Only the list of open orders was read, so shipping knows and the sale does not.
      expect(await statuses()).toEqual(["active", "refunded"]);
      expect(await shop.lines()).toMatchObject([{ state: "recorded", detail: null }]);
      orders[0] = { ...orders[0]!, orderPaymentStatus: "PAID" };
      const once = [["older", 1]];
      for (let pass = 0; pass < 2; pass++) {
        await daily();
        expect(await shop.asked()).toEqual({ now: [["older", "quantity-changed"]], times: once });
      }
      await shop.service.answerOrder(shop.target, {
        orderId: "older",
        lineItemId: "older-line",
        outcome: "handled",
      });
      await daily();
      expect(await shop.asked()).toEqual({ now: [], times: once });
      expect(await shop.ready()).toEqual([]);
      expect(await statuses()).toEqual(["active", "refunded"]);
      expect(shop.recorder).toHaveBeenCalledOnce();
    });

    it("keeps offering an order to pack until its refund is through", async () => {
      const shop = await recorded("slow");
      const order = shop.orders[0]!;
      for (const refund of [{}, { refundStatus: "PENDING" }, { refundStatus: "FAILED" }, { refundStatus: "HELD" }]) {
        await shop.says(lineRefund(order, refund));
        expect(await shop.ready()).toEqual(["slow"]);
        expect(await shop.asked()).toEqual({ now: [], times: [] });
      }
      await shop.says(lineRefund(order, issued));
      expect(await shop.ready()).toEqual([]);
      expect(await shop.asked()).toEqual({ now: [["slow", "refunded"]], times: [["slow", 1]] });
    });

    it.each([
      ["still lists it", (orders: Order[]) => (orders[0] = { ...orders[0]!, ...inFull })],
      ["lists it no more", (orders: Order[]) => (orders[0] = { ...orders[0]!, ...inFull, leftOpenList: true })],
    ])("stops offering an unshipped order to pack and tells shipping, when eBay %s", async (_name, refund) => {
      const shop = await recorded("unshipped");
      expect(await shop.ready()).toEqual(["unshipped"]);
      refund(shop.orders);
      await shop.read();
      expect(await shop.ready()).toEqual([]);
      expect(await shop.held()).toEqual([]);
      expect(await shop.unshipped()).toEqual([]);
      expect((await shop.told()).map(({ type, payload }) => [type, payload.status])).toEqual([
        ["accepted", "active"],
        ["status-changed", "refunded"],
      ]);
    });

    it("holds an order for the seller when one of its cards was refunded in full", async () => {
      const shop = await recorded("two-cards");
      const [line] = shop.orders[0]!.lineItems as Record<string, unknown>[];
      const lines = [line!, { ...line, lineItemId: "second" }];
      shop.orders[0] = { ...sold("pair", 20), lineItems: lines };
      await shop.read();
      expect(await shop.ready()).toContain("pair");
      await shop.says({
        ...inPart("15.00"),
        lineItems: [line!, { ...lines[1], refunds: [{ refundId: "r-1", amount: usd("15.00"), ...issued }] }],
      });
      expect((await shop.asked()).now).toEqual([["pair", "refunded"]]);
      expect(await shop.ready()).not.toContain("pair");
      expect(await shop.held()).toEqual([["pair", "check-sale"]]);
    });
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

  it("records new and newly placed sales while more than 500 older ones wait for a location", async () => {
    const shop = await seller([sold("new", 30)]);
    // Two more listings sell items kept somewhere this connection does not sell from.
    for (const [item, listing] of [
      ["item-b", "456"],
      ["item-c", "789"],
    ]) {
      await shop.db.query(
        `INSERT INTO channels_inventory_item_facts
         (item_id,account_id,catalog_item_id,storage_location_id,total_quantity,updated_at,item_stream_version)
         VALUES ($1,$2,'printing','storage-2',1,now(),1)`,
        [item, owner],
      );
      await shop.db.query(
        `INSERT INTO channels_ebay_sale_links
         (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
        [shop.target.connectionId, listing, variation, owner, `listing-${item}`, item, minutesAgo(120)],
      );
    }
    const waiting = (prefix: string, listing: string, count: number, soldAt: Date) =>
      shop.db.query(
        `INSERT INTO channels_ebay_order_lines
         (connection_id,order_id,line_item_id,account_id,external_listing_id,variation,quantity,unit_price_amount,sold_at,state,detail)
         SELECT $1,$2||n,'line',$3,$4,$5,1,'15.00',$6,'unmapped','storage-location-not-bound' FROM generate_series(1,$7::int) n`,
        [shop.target.connectionId, prefix, owner, listing, variation, soldAt, count],
      );
    await waiting("waiting-", "456", 501, minutesAgo(100));
    await waiting("placed-", "789", 1, minutesAgo(50));
    const recorded = async () =>
      (await shop.lines()).filter((line) => line.state !== "unmapped").map((line) => [line.order_id, line.state]);

    await shop.service.readDueOrders();
    expect(await recorded()).toEqual([["new", "recorded"]]);

    await shop.db.query(
      "UPDATE channels_inventory_item_facts SET storage_location_id='storage-1' WHERE item_id='item-c'",
    );
    await shop.later();
    await shop.service.readDueOrders();
    expect(await recorded()).toEqual([
      ["new", "recorded"],
      ["placed-1", "recorded"],
    ]);
    expect(shop.recorder.mock.calls.map(([command]) => command.inventoryItemId)).toEqual(["item-a", "item-c"]);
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

  it("marks a shipped order on eBay once, however often it hears about the package", async () => {
    const { desk, transport } = shippingEbay([sold("left", 30)]);
    const shop = await seller([], transport);
    await shop.service.readDueOrders();
    await shop.shipped("left");
    expect(await shop.service.sendDueShipments()).toBe(1);
    expect(desk.asked).toEqual([
      {
        lineItems: [{ lineItemId: "left-line", quantity: 1 }],
        shippedDate: "2026-12-22T15:00:00.000Z",
        shippingCarrierCode: "USPS",
        trackingNumber: "94001112",
      },
    ]);
    await shop.shipped("left");
    expect(await shop.service.sendDueShipments()).toBe(0);
    // A pass that stopped after eBay took it only looks, and does not send it again.
    await shop.db.query("UPDATE channels_ebay_shipments SET due_at=now(),operation_id='stopped'");
    expect(await shop.service.sendDueShipments()).toBe(1);
    expect(desk.asked).toHaveLength(1);
    expect(await shop.answers()).toEqual([
      ["left", "first", "applied", null],
      ["left", "first", "applied", null],
    ]);
  });

  it("names only what the package held, whatever else the buyer ordered", async () => {
    const { desk, transport } = shippingEbay([sold("mixed", 30, { line: { quantity: 3 } })]);
    const shop = await seller([], transport);
    await shop.service.readDueOrders();
    await shop.shipped("mixed", {
      lines: [
        ["mixed-line", 2],
        ["left-behind", 0],
      ],
    });
    await shop.service.sendDueShipments();
    expect(desk.asked).toMatchObject([{ lineItems: [{ lineItemId: "mixed-line", quantity: 2 }] }]);
  });

  it("waits while eBay is out of reach, and says so after three days", async () => {
    const { desk, transport } = shippingEbay([sold("slow", 30)]);
    const shop = await seller([], transport);
    await shop.service.readDueOrders();
    await shop.shipped("slow");
    desk.status = 503;
    expect(await shop.service.sendDueShipments()).toBe(1);
    expect(await shop.service.sendDueShipments()).toBe(0);
    const { rows } = await shop.db.query(
      "SELECT failures,round(extract(epoch FROM due_at-now())/60)::int AS waits FROM channels_ebay_shipments",
    );
    expect(rows).toEqual([{ failures: 1, waits: 1 }]);
    expect(await shop.answers()).toEqual([]);
    await shop.db.query("UPDATE channels_ebay_shipments SET due_at=now(),queued_at=now()-interval '4 days'");
    expect(await shop.service.sendDueShipments()).toBe(1);
    expect(await shop.answers()).toEqual([["slow", "first", "rejected", "unavailable"]]);
    await shop.shipmentsDue();
    expect(await shop.service.sendDueShipments()).toBe(0);
  });

  it("sends a refused shipment again when its seller asks, with the day it really left", async () => {
    const { desk, transport } = shippingEbay([sold("refused", 30)]);
    const shop = await seller([], transport);
    await shop.service.readDueOrders();
    await shop.shipped("refused");
    desk.status = 400;
    await shop.service.sendDueShipments();
    expect(await shop.answers()).toEqual([["refused", "first", "rejected", "refused"]]);
    desk.status = 201;
    await shop.shipped("refused", { retry: "second" });
    expect(await shop.service.sendDueShipments()).toBe(1);
    expect(desk.taken).toMatchObject([
      {
        lineItems: [{ lineItemId: "refused-line", quantity: 1 }],
        shippedDate: "2026-12-22T15:00:00.000Z",
        trackingNumber: "94001112",
      },
    ]);
    expect((await shop.answers()).at(-1)).toEqual(["refused", "second", "applied", null]);
  });

  it("tells eBay nothing about a package it cannot describe or an account no longer connected", async () => {
    const { desk, transport } = shippingEbay([sold("gone", 30)]);
    const shop = await seller([], transport);
    await shop.service.readDueOrders();
    await shop.shipped("unknown", { lines: [] });
    await shop.service.sendDueShipments();
    await shop.shipped("gone");
    await shop.feed.disconnectChannelConnection(shop.target, context());
    await shop.service.sendDueShipments();
    expect(desk.asked).toEqual([]);
    expect(await shop.answers()).toEqual([
      ["unknown", "first", "rejected", "order-not-found"],
      ["gone", "first", "rejected", "not-connected"],
    ]);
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
    expect(await shop.held()).toEqual([["kept", "check-sale"]]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await shop.feed.disconnectChannelConnection(shop.target, context());
    expect(warn.mock.calls).toEqual([
      [expect.any(String), { connectionId: shop.target.connectionId, openOrders: 1, unrecordedSales: 1 }],
    ]);
    warn.mockRestore();
    for (const table of [
      "channels_ebay_order_reads",
      "channels_ebay_order_lines",
      "channels_ebay_sale_links",
      "channel_order_attention",
    ])
      expect((await shop.db.query(`SELECT 1 FROM ${table}`)).rows, table).toEqual([]);
    expect(await shop.held()).toEqual([]);
    expect(await shop.service.readDueOrders()).toBe(0);
  });
});
