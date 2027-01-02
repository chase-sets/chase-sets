import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { CapturedOrderValue } from "../domain/contracts";

const ordersAtOnce = 100;

export type UnmatchedOrder = Readonly<{
  providerEventId: string;
  /** The newest whole read of the order, as its connector sent it. */
  record: unknown;
  /** What the newest read of any kind says, and its place among the connection's reads. */
  providerOrderStatus: CapturedOrderValue;
  sequence: string;
  firstReadAt: string;
  revision: string | null;
}>;

/**
 * Orders still waiting to ship whose cards had their chance to be matched to a recorded sale, oldest
 * first: every order first read before `readBefore`, and every one whose stock the seller settled by
 * hand, which never gets a sale. One that waits for the seller to say which card sold is not ready to pack.
 */
export async function readUnmatchedOrders(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; readBefore: string; finishedStatuses: readonly string[] }>,
): Promise<readonly UnmatchedOrder[]> {
  const { rows } = await db.query<{
    provider_event_id: string;
    record: unknown;
    provider_order_status: CapturedOrderValue;
    sequence: string;
    first_read_at: Date | string;
    revision: string | null;
  }>(
    `SELECT whole.provider_event_id,whole.record,newest.provider_order_status,newest.sequence::text,
       waiting.first_read_at,orders.revision::text
     FROM (
       SELECT order_reference,min(received_at) AS first_read_at,bool_or(state='refused') AS settled
       FROM channel_fulfillment_observations
       WHERE connection_id=$1
         AND (state IN ('awaiting-sale','sale-absent') OR (state='refused' AND reason='settled-by-seller'))
       GROUP BY order_reference
     ) waiting
     LEFT JOIN channel_fulfillment_orders orders ON orders.connection_id=$1
       AND orders.order_reference=waiting.order_reference
     JOIN LATERAL (
       SELECT observation.provider_event_id,observation.sequence,payload.payload->'records'->0 AS record
       FROM channel_fulfillment_observations observation
       JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
       WHERE observation.connection_id=$1 AND observation.order_reference=waiting.order_reference
         AND payload.payload->'records'->0->>'variant'='full'
       ORDER BY observation.sequence DESC LIMIT 1
     ) whole ON true
     JOIN LATERAL (
       SELECT observation.sequence,payload.payload->'records'->0->'providerOrderStatus' AS provider_order_status
       FROM channel_fulfillment_observations observation
       JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
       WHERE observation.connection_id=$1 AND observation.order_reference=waiting.order_reference
       ORDER BY observation.sequence DESC LIMIT 1
     ) newest ON true
     WHERE (waiting.settled OR waiting.first_read_at<=$2::timestamptz)
       AND orders.accepted_at IS NULL AND (orders.last_sequence IS NULL OR orders.last_sequence<whole.sequence)
       AND NOT (newest.provider_order_status->>'value'=ANY($3::text[]))
       AND NOT EXISTS (SELECT 1 FROM channel_order_attention asked WHERE asked.connection_id=$1
         AND asked.order_reference=waiting.order_reference AND asked.reason='tcgplayer-order-card-unclear'
         AND asked.resolved_at IS NULL)
     ORDER BY waiting.first_read_at,waiting.order_reference LIMIT $4`,
    [input.connectionId, input.readBefore, input.finishedStatuses, ordersAtOnce],
  );
  return rows.map((row) => ({
    providerEventId: row.provider_event_id,
    record: row.record,
    providerOrderStatus: row.provider_order_status,
    sequence: row.sequence,
    firstReadAt: new Date(row.first_read_at).toISOString(),
    revision: row.revision,
  }));
}
