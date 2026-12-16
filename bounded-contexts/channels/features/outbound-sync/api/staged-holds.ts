import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { stagedHoldReasons, type StagedHoldReason } from "../domain/contracts";

// Recovery never bypasses a dispatch window or resets an unrelated inventory hold.
export async function retryAfterConnectorRecovery(
  db: PgQueryable,
  connectionId: string,
  at: string,
  recovery: "paired" | "refresh" | "signed-in",
  /**
   * Release only holds stamped before this time. A hold without a current stamp (recorded before
   * stamping, or written by an older pod during a rolling deploy, which bumps the revision without
   * restamping) is never released this way; it keeps the other paths.
   */
  reportedBefore?: string,
) {
  const reasons =
    recovery === "paired"
      ? ["staged-signIn", "staged-session"]
      : [recovery === "refresh" ? "staged-session" : "staged-signIn"];
  // In-flight rows (for example a manual run that claimed a hold early) drop the carried code so
  // releasing the run cannot restore it. Lock in settlement's operation_id order, and leave their
  // revision and timing to settlement's fence.
  await db.query(
    `UPDATE channel_outbound_operations AS operation
     SET staged_hold_count=0, last_rejection_code=NULL,
         next_attempt_at=CASE WHEN operation.status='pending' THEN $2::timestamptz ELSE operation.next_attempt_at END,
         revision=CASE WHEN operation.status='pending' THEN operation.revision+1 ELSE operation.revision END
     FROM (
       SELECT operation_id FROM channel_outbound_operations
       WHERE connection_id=$1 AND status IN ('pending','in-flight') AND last_rejection_code = ANY($3::text[])
         AND ($4::timestamptz IS NULL OR (staged_hold_revision = revision AND staged_hold_at < $4::timestamptz))
       ORDER BY operation_id FOR UPDATE
     ) AS locked
     WHERE operation.operation_id=locked.operation_id`,
    [connectionId, at, reasons, reportedBefore ?? null],
  );
  // A connector reservation in flight during recovery can still report a session hold it observed
  // before. Remember those reservations so their late reports are released on arrival too.
  if (recovery !== "signed-in")
    await db.query(
      `UPDATE channel_connector_pairings SET session_recovered_reservations = ARRAY(
         SELECT DISTINCT reservation_id FROM channel_outbound_operations
         WHERE connection_id=$1 AND status='in-flight' AND claimant_kind='connector' AND reservation_id IS NOT NULL
         ORDER BY reservation_id)
       WHERE connection_id=$1 AND state='paired'`,
      [connectionId],
    );
}

/** Whether the connector session recovered while this reservation was in flight. */
export async function sessionRecoveredDuring(db: PgQueryable, connectionId: string, reservationId: string) {
  const result = await db.query(
    `SELECT 1 FROM channel_connector_pairings
     WHERE connection_id=$1 AND state='paired' AND $2 = ANY(session_recovered_reservations)`,
    [connectionId, reservationId],
  );
  return result.rows.length > 0;
}

export async function readStagedHolds(db: PgQueryable, scope: { accountId: string; connectionId?: string }) {
  const result = await db.query<{ reason: string; listings: number; reconnect_id: string | null }>(
    `SELECT o.last_rejection_code AS reason, count(DISTINCT o.listing_id)::int AS listings,
       CASE WHEN o.last_rejection_code='staged-session' THEN c.connection_id END AS reconnect_id
     FROM channel_connections c JOIN channel_outbound_operations o USING (connection_id)
     WHERE c.account_id=$1 AND c.provider_key='tcgplayer' AND c.status='active'
       AND ($2::text IS NULL OR c.connection_id=$2)
       AND o.status IN ('pending','in-flight') AND o.last_rejection_code = ANY($3::text[])
     GROUP BY o.last_rejection_code, reconnect_id ORDER BY reconnect_id`,
    [scope.accountId, scope.connectionId ?? null, stagedHoldReasons.map((reason) => `staged-${reason}`)],
  );
  const actionable: readonly StagedHoldReason[] = ["signIn", "session", "pending", "invalid", "absent", "duplicate"];
  return stagedHoldReasons
    .flatMap((reason) => {
      return result.rows
        .filter((row) => row.reason === `staged-${reason}`)
        .map((row) => ({ reason, listings: row.listings, reconnectId: row.reconnect_id }));
    })
    .sort(
      (a, b) =>
        Number(actionable.includes(b.reason)) - Number(actionable.includes(a.reason)) || b.listings - a.listings,
    );
}
