import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** One stock reduction a shipped Chase Sets order made. */
export type ShippedOrderStock = Readonly<{ orderId: string; itemId: string; eventId: string; quantity: number }>;

/** The stock each of these orders of one seller took. Stock is taken when an order ships, so one still here has none. */
export async function readShippedOrderStock(
  db: PgQueryable,
  accountId: string,
  orderIds: readonly string[],
): Promise<readonly ShippedOrderStock[]> {
  if (!orderIds.length) return [];
  const { rows } = await db.query<{ order_id: string; item_id: string; event_id: string; quantity: number }>(
    // A consumed hold names the exact event that took its stock, so an item's long history is never searched.
    `SELECT held.source_ref->>'orderId' AS order_id, held.item_id, taken.event_id,
            -(taken.payload->>'quantityDelta')::int AS quantity
       FROM inventory_holds held
       JOIN event_store_events consumed
         ON consumed.stream_id = 'inventory.hold-' || held.hold_id AND consumed.event_type = 'inventory.hold.consumed'
       JOIN event_store_events taken
         ON taken.stream_id = consumed.metadata->'inventoryConsumptionPair'->>'pairedStreamId'
        AND taken.stream_version = (consumed.metadata->'inventoryConsumptionPair'->>'pairedStreamVersion')::bigint
      WHERE held.account_id = $1 AND held.status = 'consumed' AND held.source_ref->>'orderId' = ANY($2::text[])
      ORDER BY order_id, held.item_id, taken.stream_version`,
    [accountId, orderIds],
  );
  return rows.map((row) => ({
    orderId: row.order_id,
    itemId: row.item_id,
    eventId: row.event_id,
    quantity: row.quantity,
  }));
}
