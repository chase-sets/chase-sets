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
    `SELECT held.order_id, held.item_id, taken.event_id, -(taken.payload->>'quantityDelta')::int AS quantity
       FROM (SELECT DISTINCT item_id, source_ref->>'orderId' AS order_id
               FROM inventory_holds
              WHERE account_id = $1 AND status = 'consumed' AND source_ref->>'orderId' = ANY($2::text[])) held
       JOIN event_store_events taken
         ON taken.stream_id = 'inventory.item-' || held.item_id AND taken.event_type = 'inventory.item.adjusted'
        AND taken.payload->>'reasonCode' = 'sale-consumed'
        AND taken.payload->'sourceRef'->>'orderId' = held.order_id
      ORDER BY held.order_id, held.item_id, taken.stream_version`,
    [accountId, orderIds],
  );
  return rows.map((row) => ({
    orderId: row.order_id,
    itemId: row.item_id,
    eventId: row.event_id,
    quantity: row.quantity,
  }));
}
