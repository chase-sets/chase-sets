import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelOrderShipTo } from "../domain/contracts";
import { acceptedReadyToShipSql } from "./pick-sales";

/** An order's kept address, and when its read was received: it is deleted 90 days after that. */
export type KeptShipTo = Readonly<{ shipTo: ChannelOrderShipTo; receivedAt: string }>;

/**
 * The address the label and slip of these TCGplayer orders need, in the order asked: that of the
 * latest accepted read of each order. Null for one that no longer waits to ship, or whose address no
 * longer takes a label here. Undefined for an order of a channel that keeps the address itself.
 */
export async function readKeptShipTo(
  db: PgQueryable,
  accountId: string,
  orders: readonly Readonly<{ connectionId: string; externalOrderReference: string }>[],
): Promise<readonly (KeptShipTo | null | undefined)[]> {
  if (!orders.length) return [];
  const { rows } = await db.query<{
    position: number;
    ship_to: ChannelOrderShipTo | null;
    received_at: Date | string | null;
  }>(
    `SELECT (request.ordinality - 1)::int AS position,kept.ship_to,kept.received_at
     FROM unnest($2::text[],$3::text[]) WITH ORDINALITY AS request(connection_id,order_reference,ordinality)
     JOIN channel_connections connection ON connection.connection_id=request.connection_id
       AND connection.account_id=$1 AND connection.provider_key='tcgplayer'
     LEFT JOIN channel_fulfillment_orders orders ON orders.connection_id=request.connection_id
       AND orders.order_reference=request.order_reference AND orders.account_id=$1
       AND orders.status='active' AND ${acceptedReadyToShipSql}
     LEFT JOIN LATERAL (
       SELECT payload.payload->'records'->0->'shipTo' AS ship_to,payload.received_at
       FROM channel_fulfillment_observations observation
       JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
       WHERE observation.connection_id=orders.connection_id AND observation.order_reference=orders.order_reference
         AND observation.state='accepted' AND payload.payload->'records'->0->>'variant'='full'
       ORDER BY observation.sequence DESC LIMIT 1
     ) kept ON true`,
    [accountId, orders.map((order) => order.connectionId), orders.map((order) => order.externalOrderReference)],
  );
  const kept = new Map(rows.map((row) => [row.position, row]));
  return orders.map((_, index) => {
    const row = kept.get(index);
    if (!row) return undefined;
    const { ship_to: shipTo, received_at: receivedAt } = row;
    return shipTo?.country === "US" && receivedAt ? { shipTo, receivedAt: new Date(receivedAt).toISOString() } : null;
  });
}
