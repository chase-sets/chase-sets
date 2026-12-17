import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildInventoryTurnaroundProjectionHandlers, buildInventoryTurnaroundPublicationHandlers } from "./projection";

/** Records inserts keyed by table and primary key, honouring ON CONFLICT DO NOTHING. */
function memoryDb() {
  const tables = new Map<string, Map<string, readonly unknown[]>>();
  const db = {
    async query(sql: string, values: readonly unknown[] = []) {
      const table = /INSERT INTO (\w+)/.exec(sql)?.[1];
      if (!table) throw new Error(`unexpected statement: ${sql}`);
      expect(sql).toContain("ON CONFLICT");
      expect(sql).toContain("DO NOTHING");
      const rows = tables.get(table) ?? new Map<string, readonly unknown[]>();
      tables.set(table, rows);
      const key = String(values[0]);
      if (!rows.has(key)) rows.set(key, values);
      return { rows: [], rowCount: 1 };
    },
  };
  const snapshot = () =>
    Object.fromEntries([...tables].map(([name, rows]) => [name, [...rows.values()]] as const).sort());
  return { db: db as unknown as PgQueryable, snapshot };
}

const timing = { occurredAt: "2026-01-03T02:00:00.000Z", recordedAt: "2026-01-03T02:00:01.000Z" };

function inventoryEvent(type: string, data: Record<string, unknown>, id: string, streamId: string): TransportEvent {
  return buildTransportEvent(type, data, { id, streamId, streamVersion: 1, timing });
}

const receipt = { quantity: 2, status: "actual", currencyCode: "USD", totalCents: "1200", allocation: [] };

const inventoryEvents = [
  inventoryEvent(
    "inventory.item.created",
    {
      itemId: "inv_1",
      accountId: "acc_a",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      totalQuantity: 2,
      acquisitionCostAmount: "6.00",
      acquisitionOccurrence: { kind: "occurred", occurredAt: "2026-01-02T00:00:00.000Z", source: "seller-supplied" },
      receipt,
    },
    "evt_created",
    "inventory.item-inv_1",
  ),
  inventoryEvent(
    "inventory.item.adjusted",
    {
      itemId: "inv_1",
      quantityDelta: 1,
      reason: "restock",
      acquisitionOccurrence: { kind: "unknown" },
      receipt: { ...receipt, quantity: 1, totalCents: "500" },
    },
    "evt_restock",
    "inventory.item-inv_1",
  ),
  inventoryEvent(
    "inventory.item.adjusted",
    { itemId: "inv_1", quantityDelta: -1, reason: "sale-consumed" },
    "evt_sold",
    "inventory.item-inv_1",
  ),
  inventoryEvent(
    "inventory.receipt.cost-corrected",
    {
      itemId: "inv_1",
      receiptId: "evt_created",
      correctsEntryId: "evt_created",
      reason: "invoice",
      receipt: { ...receipt, totalCents: "1100" },
    },
    "evt_fix",
    "inventory.receipt-cost-inv_1",
  ),
  inventoryEvent(
    "inventory.external-channel-sale.recorded",
    {
      eventVersion: 1,
      accountId: "acc_a",
      inventoryItemId: "inv_0",
      requestedQuantity: 3,
      unitPriceAmount: "4.25",
      channelFeeAmount: "1.10",
      currencyCode: "USD",
      soldAt: "2026-01-01T00:00:00.000Z",
      // Inventory applied two units; the third was already gone and was refused.
      result: { requestedQuantity: 3, appliedQuantity: 2, refusedQuantity: 1 },
    },
    "evt_sale",
    "inventory.external-channel-sale-k1",
  ),
];

describe("turnaround projection", () => {
  it("records sale, receipt and correction facts in cents keyed by event, pricing only applied units", async () => {
    const { db, snapshot } = memoryDb();
    const handlers = buildInventoryTurnaroundProjectionHandlers(db);
    for (const event of inventoryEvents) await handlers[event.type]!(event);
    expect(snapshot()).toEqual({
      inventory_turnaround_items: [["inv_1", "acc_a"]],
      inventory_turnaround_receipt_entries: [
        [
          "evt_created",
          "evt_created",
          null,
          "inv_1",
          2,
          "actual",
          "USD",
          "1200",
          "2026-01-02T00:00:00.000Z",
          "seller-supplied",
          timing.recordedAt,
        ],
        ["evt_restock", "evt_restock", null, "inv_1", 1, "actual", "USD", "500", null, null, timing.recordedAt],
        ["evt_fix", "evt_created", "evt_created", "inv_1", 2, "actual", "USD", "1100", null, null, timing.recordedAt],
      ],
      inventory_turnaround_sales: [
        // 2 applied units at 4.25, not the 3 requested; the refused unit is kept as a count.
        ["evt_sale", "acc_a", "inv_0", "USD", "850", 2, 1, "110", "2026-01-01T00:00:00.000Z", timing.recordedAt],
      ],
    });
  });

  it("replays to identical rows (red control: a second pass adds and changes nothing)", async () => {
    const { db, snapshot } = memoryDb();
    const handlers = buildInventoryTurnaroundProjectionHandlers(db);
    for (const event of inventoryEvents) await handlers[event.type]!(event);
    const first = snapshot();
    for (const event of inventoryEvents) await handlers[event.type]!(event);
    expect(snapshot()).toEqual(first);
  });

  it("subscribes only to the facts it needs", () => {
    const { db } = memoryDb();
    expect(Object.keys(buildInventoryTurnaroundProjectionHandlers(db)).sort()).toEqual([
      "inventory.external-channel-sale.recorded",
      "inventory.item.adjusted",
      "inventory.item.created",
      "inventory.receipt.cost-corrected",
    ]);
  });

  it("records Marketplace listing ownership and orderable transitions, including empty historical publications", async () => {
    const { db, snapshot } = memoryDb();
    const handlers = buildInventoryTurnaroundPublicationHandlers(db);
    const events = [
      buildTransportEvent(
        "marketplace.listing.created",
        { listingId: "lst_1", accountId: "acc_a", inventoryItemId: "inv_1" },
        { id: "evt_l1", streamId: "marketplace.listing-lst_1", streamVersion: 1, timing },
      ),
      buildTransportEvent(
        "marketplace.listing.published",
        { listingId: "lst_1", sellerAccountId: "acc_a", publishedAt: "2026-01-04T00:00:00.000Z" },
        { id: "evt_l2", streamId: "marketplace.listing-lst_1", streamVersion: 2, timing },
      ),
      buildTransportEvent(
        "marketplace.listing.paused",
        { reason: "seller" },
        {
          id: "evt_l3",
          streamId: "marketplace.listing-lst_1",
          streamVersion: 3,
          timing,
        },
      ),
      buildTransportEvent(
        "marketplace.listing.published",
        {},
        {
          id: "evt_l4",
          streamId: "marketplace.listing-lst_1",
          streamVersion: 4,
          timing,
        },
      ),
    ];
    for (const pass of [1, 2]) for (const event of events) await handlers[event.type]!(event);
    expect(snapshot()).toEqual({
      inventory_turnaround_listing_states: [
        ["evt_l2", "lst_1", 2, "active", "2026-01-04T00:00:00.000Z"],
        ["evt_l3", "lst_1", 3, "inactive", timing.occurredAt],
        ["evt_l4", "lst_1", 4, "active", timing.occurredAt],
      ],
      inventory_turnaround_listings: [["lst_1", "inv_1", "acc_a"]],
    });
  });
});
