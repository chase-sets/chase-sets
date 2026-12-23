import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { connectorInboundRetentionWindowSeconds } from "../../connector-feed/domain/retention";
import type { AdmittedConnectorInboundEvent } from "../../connector-feed/read-model/inbound";
import { fulfillmentObservationKind } from "../domain/contracts";

const newestReads = 1_000;
const unfinishedReads = 100;

/**
 * The newest reads of a connection's orders that are not settled yet, so a new order reaches packing
 * without waiting for the sweep over every read ever admitted. The sweep still finds older ones.
 */
export async function readUnfinishedFulfillment(
  db: PgQueryable,
  connectionId: string,
): Promise<readonly AdmittedConnectorInboundEvent[]> {
  const { rows } = await db.query<{
    provider_event_id: string;
    provider_object_reference: string;
    received_at: Date | string;
    admitted_sequence: string;
    payload: Extract<AdmittedConnectorInboundEvent["content"], { state: "available" }>["payload"] | null;
  }>(
    `SELECT event.provider_event_id,event.provider_object_reference,event.received_at,event.admitted_sequence::text,
       payload.payload
     FROM (
       SELECT provider_event_id,provider_object_reference,received_at,admitted_sequence
       FROM channel_connector_inbound_events WHERE connection_id=$1 AND event_kind=$2
         AND received_at > CURRENT_TIMESTAMP - make_interval(secs => $5)
       ORDER BY admitted_sequence DESC LIMIT $3
     ) event
     LEFT JOIN channel_fulfillment_observations observation USING (provider_event_id)
     LEFT JOIN channel_connector_inbound_payloads payload USING (provider_event_id)
     WHERE observation.state IS NULL OR observation.state IN ('awaiting-sale','sale-absent')
     ORDER BY event.admitted_sequence DESC LIMIT $4`,
    [
      connectionId,
      fulfillmentObservationKind,
      newestReads,
      unfinishedReads,
      connectorInboundRetentionWindowSeconds["order-observation"],
    ],
  );
  return rows.map((row) => ({
    providerEventId: row.provider_event_id,
    connectionId,
    inboundKind: fulfillmentObservationKind,
    externalReference: row.provider_object_reference,
    receivedAt: new Date(row.received_at).toISOString(),
    sequence: row.admitted_sequence,
    content: row.payload === null ? { state: "expired" } : { state: "available", payload: row.payload },
  }));
}
