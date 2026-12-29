import { createCheckpointKey, projectionGroupRowsIncompleteSql } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const shipmentSourceProjection = "support-shipment-source-projection";
export const shipmentSourceCheckpointKey = createCheckpointKey({
  projectionName: shipmentSourceProjection,
  sourceContextName: "fulfillment",
  subscriptionVersion: 2,
});

/**
 * When the last of an order's shipments was delivered, null when none was, or "unknown" while the shipment rows
 * can miss a delivery: before their first replay, during a rebuild, after a crash emptied them, or while one of
 * the order's shipments is stopped at an event. One statement, so the rows and their state are read together.
 */
export async function getOrderDelivery(
  db: PgQueryable,
  orderId: string,
): Promise<Readonly<{ deliveredAt: string | null }> | "unknown"> {
  const result = await db.query<{ last_delivered_at: string | null; delivery_unknown: boolean }>(
    `SELECT
       (
         SELECT MAX(shipment.delivered_at)::text
         FROM support_shipment_sources AS shipment
         WHERE shipment.order_id = $1
       ) AS last_delivered_at,
       ${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })}
       OR EXISTS (
         SELECT 1
         FROM support_shipment_sources AS shipment
         JOIN event_projection_blocked_streams AS stopped
           ON stopped.stream_id = 'fulfillment.shipment-' || shipment.shipment_id
         WHERE shipment.order_id = $1
           AND stopped.projection_key = ANY($4::text[])
           AND stopped.state IN ('blocked', 'retrying')
       ) AS delivery_unknown`,
    [orderId, "platform-operations", shipmentSourceProjection, [shipmentSourceCheckpointKey]],
  );
  const row = result.rows[0];
  if (!row) throw new Error("The order delivery read returned no row.");
  return row.delivery_unknown ? "unknown" : { deliveredAt: row.last_delivered_at };
}
