import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { OutboundSyncRuntimeDependencies } from "../domain/contracts";
import { endPendingTrackingWriteBacks } from "./tracking-writeback";

/**
 * Closes work still waiting on a disconnected connection, which nobody can claim any more. Work already handed out
 * keeps its lease and ends through the usual recovery, because its result on the channel is not known here.
 */
export async function endWorkOfDisconnectedConnections(
  deps: Pick<OutboundSyncRuntimeDependencies, "db" | "recordTrackingWriteBackOutcome">,
  at: string,
): Promise<number> {
  return withPgTransaction(deps.db, async (db: PgQueryable) => {
    const listings = await db.query(
      `UPDATE channel_outbound_operations AS operation
         SET status='failed',revision=operation.revision+1,terminal_reason='connection-disconnected',terminal_at=$1
       FROM (SELECT waiting.operation_id FROM channel_outbound_operations waiting
              JOIN channel_connections connection ON connection.connection_id=waiting.connection_id
                AND connection.status='disconnected'
              WHERE waiting.status='pending'
              ORDER BY waiting.enqueued_at,waiting.operation_id LIMIT 1000 FOR UPDATE OF waiting SKIP LOCKED) ended
       WHERE operation.operation_id=ended.operation_id`,
      [at],
    );
    const writeBacks = await endPendingTrackingWriteBacks(db, at);
    for (const operation of writeBacks)
      await deps.recordTrackingWriteBackOutcome?.(
        db,
        operation,
        { outcome: { kind: "rejected", reason: "not-connected" } },
        at,
      );
    return Number(listings.rowCount ?? 0) + writeBacks.length;
  });
}
