import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelPickPorts } from "../api/pick-contract";
import { channelFulfillmentRecordId } from "../domain/record";

export type UnshippedOrders = Readonly<{
  /** Each channel with orders to ship, by its provider key. */
  channels: readonly Readonly<{ providerKey: string; orders: number }>[];
  /** Shipments of Chase Sets orders that have not left. */
  shipments: number;
}>;

/**
 * How many orders a seller still has to ship. A channel can take a while to show an order as
 * shipped, so one marked shipped here is left out. Null when the channels cannot be asked, which is
 * not the same as no orders.
 */
export async function readUnshippedOrders(
  db: PgQueryable,
  ports: Partial<Pick<ChannelPickPorts, "channelUnshippedOrderResolver">>,
  sellerAccountId: string,
): Promise<UnshippedOrders | null> {
  if (!ports.channelUnshippedOrderResolver) return null;
  const orders = (await ports.channelUnshippedOrderResolver(sellerAccountId)).map((order) => ({
    providerKey: order.providerKey,
    streamId: `fulfillment.channel-fulfillment-record-${channelFulfillmentRecordId({ ...order, accountId: sellerAccountId })}`,
  }));
  const dispatched = new Set(
    orders.length
      ? (
          await db.query<{ stream_id: string }>(
            `SELECT DISTINCT stream_id FROM event_store_events
             WHERE stream_id=ANY($1::text[]) AND event_type='fulfillment.channel-fulfillment-record.dispatched'`,
            [orders.map((order) => order.streamId)],
          )
        ).rows.map((row) => row.stream_id)
      : [],
  );
  const channels = new Map<string, number>();
  for (const { providerKey, streamId } of orders)
    if (!dispatched.has(streamId)) channels.set(providerKey, (channels.get(providerKey) ?? 0) + 1);
  const { rows } = await db.query<{ shipments: number }>(
    `SELECT count(*)::int AS shipments FROM fulfillment_shipment_pages
     WHERE seller_account_id=$1 AND (status IN ('awaiting-package','packing','awaiting-label','label-attached')
       OR (status='exception' AND dispatched_at IS NULL))`,
    [sellerAccountId],
  );
  return {
    channels: [...channels].sort().map(([providerKey, count]) => ({ providerKey, orders: count })),
    shipments: rows[0]!.shipments,
  };
}
