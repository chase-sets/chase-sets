import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import { ConnectorPairingError } from "../domain/contracts";

/**
 * The audit context for an event a paired extension causes: the connection's tenant and account,
 * performed by the seller who paired it. A closed or foreign pairing has none.
 */
export async function readConnectorPairingContext(
  db: PgQueryable,
  connectionId: string,
  pairingId: string,
): Promise<EventStoreContext> {
  const result = await db.query<{ user_id: string; tenant_id: string; for_account_id: string }>(
    `SELECT pairing.user_id,opening.tenant_id,opening.for_account_id
       FROM channel_connector_pairings AS pairing
       JOIN LATERAL (
         SELECT event.tenant_id,event.for_account_id FROM event_store_events AS event
          WHERE event.stream_id='channels.connection-' || pairing.connection_id
          ORDER BY event.stream_version LIMIT 1
       ) AS opening ON true
      WHERE pairing.pairing_id=$1 AND pairing.connection_id=$2 AND pairing.state='paired'
        AND opening.for_account_id=pairing.account_id`,
    [pairingId, connectionId],
  );
  const row = result.rows[0];
  if (!row || result.rows.length !== 1) throw new ConnectorPairingError("invalid-credential");
  return {
    tenantId: row.tenant_id,
    audit: { performedByUserId: parseTypedId(row.user_id, "usr"), forAccountId: row.for_account_id },
  } as EventStoreContext;
}
