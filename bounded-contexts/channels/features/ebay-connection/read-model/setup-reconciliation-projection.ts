import { createProjectionHandlerSet, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { channelConnectionEventCodec } from "../../connections/domain/codec";
import { ebaySellerSetupSelectedCodec } from "../domain/setup-selection";
import { ebaySellerSetupFallbackRevision, ebaySellerSetupReconciliationPolicy } from "../domain/setup-reconciliation";
import { lockSetupConnection, readFirstSetupActivation } from "./setup-reconciliation-connection";

export function createEbaySellerSetupReconciliationProjector(pool: PgTransactionalPool) {
  const cadence = ebaySellerSetupReconciliationPolicy.defaultValue.cadenceSeconds;
  const handlers: ProjectorHandlerMap = {
    "channels.ebay-seller-setup.selected": async (envelope) => {
      const { data } = ebaySellerSetupSelectedCodec.decode({ eventType: envelope.type, payload: envelope.data });
      if (
        envelope.streamId !== `channels.ebay-seller-setup-${data.connectionId}` ||
        envelope.streamVersion !== data.setupGeneration
      )
        return;
      await apply(data.connectionId, async (db, connection) => {
        const {
          rows: [head],
        } = await db.query<{ setup_generation: string }>(
          "SELECT setup_generation FROM channels_ebay_setup_cycles WHERE connection_id=$1 ORDER BY setup_generation DESC LIMIT 1",
          [data.connectionId],
        );
        const latest = Number(head?.setup_generation ?? 0);
        if (latest === data.setupGeneration) return;
        const superseded = latest > data.setupGeneration;
        if (!superseded) await retire(db, data.connectionId);
        await db.query(
          `INSERT INTO channels_ebay_setup_cycles (connection_id, setup_generation, account_id, selected_at, policy_revision, due_at, retired)
            SELECT connection_id,$2,$3,$4,$5,
              CASE WHEN NOT (disconnected OR $7) AND first_activated_at IS NOT NULL
                THEN GREATEST(first_activated_at,$4::timestamptz) + $6 * interval '1 second' END,
              disconnected OR $7
              FROM channels_ebay_setup_lifecycle WHERE connection_id=$1
              ON CONFLICT (connection_id, setup_generation) DO NOTHING`,
          [
            data.connectionId,
            data.setupGeneration,
            connection.accountId,
            envelope.timing.occurredAt,
            ebaySellerSetupFallbackRevision,
            cadence,
            superseded,
          ],
        );
      });
    },
    "channels.connection.activated": async (envelope) => {
      const { data } = channelConnectionEventCodec.decode({ eventType: envelope.type, payload: envelope.data });
      if (envelope.streamId !== `channels.connection-${data.connectionId}`) return;
      await apply(data.connectionId, async (db, connection) => {
        const first = await readFirstSetupActivation(db, connection.stream);
        if (!first) return;
        await db.query(
          "UPDATE channels_ebay_setup_lifecycle SET first_activated_at=$2 WHERE connection_id=$1 AND first_activated_at IS NULL",
          [data.connectionId, first],
        );
        await db.query(
          `UPDATE channels_ebay_setup_cycles SET due_at=GREATEST(selected_at,$2::timestamptz) + $3 * interval '1 second'
            WHERE connection_id=$1 AND NOT retired AND due_at IS NULL
              AND EXISTS (SELECT 1 FROM channels_ebay_setup_lifecycle WHERE connection_id=$1 AND NOT disconnected)`,
          [data.connectionId, first, cadence],
        );
      });
    },
    "channels.connection.disconnected": async (envelope) => {
      const { data } = channelConnectionEventCodec.decode({ eventType: envelope.type, payload: envelope.data });
      if (envelope.streamId !== `channels.connection-${data.connectionId}`) return;
      await apply(data.connectionId);
    },
  };

  async function apply(
    connectionId: string,
    work?: (db: PgQueryable, connection: NonNullable<Awaited<ReturnType<typeof lockSetupConnection>>>) => Promise<void>,
  ) {
    await withPgTransaction(pool, async (db) => {
      // Serialize the join and claims with the canonical Connection writer, not delivery order.
      const connection = await lockSetupConnection(db, connectionId);
      if (!connection) return;
      if (connection.lifecycleEvent === "channels.connection.disconnected") {
        await db.query(
          `INSERT INTO channels_ebay_setup_lifecycle (connection_id,disconnected) VALUES ($1,true)
            ON CONFLICT (connection_id) DO UPDATE SET disconnected=true WHERE NOT channels_ebay_setup_lifecycle.disconnected`,
          [connectionId],
        );
        await retire(db, connectionId);
      } else {
        await db.query("INSERT INTO channels_ebay_setup_lifecycle (connection_id) VALUES ($1) ON CONFLICT DO NOTHING", [
          connectionId,
        ]);
      }
      await work?.(db, connection);
    });
  }

  return createProjectionHandlerSet({ projectionName: "ebay-seller-setup-reconciliation", handlers });
}

async function retire(db: PgQueryable, connectionId: string) {
  await db.query(
    `UPDATE channels_ebay_setup_cycles SET retired=true,due_at=NULL,lease_id=NULL,lease_until=NULL
      WHERE connection_id=$1 AND NOT retired`,
    [connectionId],
  );
}
