import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { InventoryReceiptFact } from "@chase-sets/event-core/public-event-payloads";
import { soldStockCosts, type SoldStockCost, type StockMovement } from "../domain/sold-stock-cost";

const stockPrefix = "inventory.item-";
const correctionPrefix = "inventory.receipt-cost-";

type EventRow = {
  event_id: string;
  event_type: string;
  item_id: string;
  account_id: string | null;
  quantity: number | null;
  receipt_id: string | null;
  receipt: InventoryReceiptFact | null;
};

/**
 * What the units of these stock reductions cost, by the reduction's event id. Read from the stock and
 * cost correction events in one statement, so a correction made a moment ago counts. A reduction that
 * is not one of the seller's own, or not known here, is left out. A card whose details were corrected before
 * its sale was read left the later item, so the reduction's own item counts.
 */
export async function readSoldStockCosts(
  db: PgQueryable,
  accountId: string,
  sales: readonly Readonly<{ itemId: string; eventId: string }>[],
): Promise<ReadonlyMap<string, SoldStockCost>> {
  const items = [...new Set(sales.map((sale) => sale.itemId))];
  if (!items.length) return new Map();
  const { rows } = await db.query<EventRow>(
    `WITH item AS (SELECT unnest($1::text[]) AS id
       UNION SELECT payload->>'itemId' FROM event_store_events WHERE event_id = ANY($2::text[]))
     SELECT event_id, event_type, payload->>'itemId' AS item_id, payload->>'accountId' AS account_id,
            COALESCE(payload->>'quantityDelta', payload->>'totalQuantity')::int AS quantity,
            payload->>'receiptId' AS receipt_id, payload->'receipt' AS receipt
       FROM event_store_events
      WHERE stream_id = ANY(ARRAY(SELECT prefix || item.id FROM item CROSS JOIN unnest($3::text[]) AS prefix))
        AND event_type IN ('inventory.item.created', 'inventory.item.adjusted', 'inventory.receipt.cost-corrected')
      ORDER BY stream_id, stream_version`,
    [items, sales.map((sale) => sale.eventId), [stockPrefix, correctionPrefix]],
  );
  const owned = new Set(
    rows.flatMap((row) =>
      row.event_type === "inventory.item.created" && row.account_id === accountId ? [row.item_id] : [],
    ),
  );
  // Each correction names the entry before it, so the last one is the receipt's current cost.
  const corrected = new Map(
    rows.flatMap((row) =>
      row.event_type === "inventory.receipt.cost-corrected" && row.receipt_id !== null
        ? [[row.receipt_id, row.receipt] as const]
        : [],
    ),
  );
  const movements = new Map<string, StockMovement[]>();
  for (const row of rows) {
    if (row.event_type === "inventory.receipt.cost-corrected" || !row.quantity || !owned.has(row.item_id)) continue;
    const moved = movements.get(row.item_id) ?? [];
    moved.push({
      eventId: row.event_id,
      quantity: row.quantity,
      receipt: corrected.get(row.event_id) ?? row.receipt,
    });
    movements.set(row.item_id, moved);
  }
  const asked = new Set(sales.map((sale) => sale.eventId));
  return new Map([...movements.values()].flatMap((moved) => [...soldStockCosts(moved, asked)]));
}
