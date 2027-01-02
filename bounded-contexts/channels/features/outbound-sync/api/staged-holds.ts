import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { connectionWideStagedHolds, stagedHoldReasons } from "../domain/contracts";
import { heldRaiseReason } from "../domain/held-raise";
import { mapStagedHold, needsSeller, raiseHold, unconfirmedHold, type StagedHold } from "../domain/staged-hold";
import { readRaiseHold } from "../../tcgplayer-orders/read-model/raise-hold";
import { readUnconfirmedHolds } from "../read-model/unconfirmed-listings";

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

/**
 * What waits for each reason. A change for a listing without a TCGplayer row isn't handed to the extension, so nobody
 * records why it waits: the missing row tells. What the extension did report comes first while it still decides when
 * the change is tried again. A blocked listing's last change isn't wanted any more and is never counted for a missing
 * row, but one that takes a listing down is, whatever became of its row.
 */
export async function readStagedHolds(db: PgQueryable, scope: { accountId: string; connectionId?: string }) {
  const result = await db.query<{ reason: string; listings: number; reconnect_id: string | null }>(
    `SELECT held.reason, count(DISTINCT o.listing_id)::int AS listings,
       CASE WHEN held.reason='staged-session' THEN c.connection_id END AS reconnect_id
     FROM channel_connections c JOIN channel_outbound_operations o USING (connection_id)
     LEFT JOIN channels_channel_listing_links link ON link.connection_id=o.connection_id
       AND link.listing_id=o.listing_id AND link.channel_listing_id=o.channel_listing_id
     CROSS JOIN LATERAL (SELECT CASE
       WHEN o.status<>'pending' OR link.listing_id IS NULL OR link.external_listing_id IS NOT NULL
         THEN o.last_rejection_code
       WHEN link.publish_state='blocked' AND o.operation_kind<>'delist' THEN NULLIF(o.last_rejection_code,'staged-unlinked')
       WHEN o.last_rejection_code = ANY($3::text[]) AND (o.operation_kind='delist' OR o.next_attempt_at > $4::timestamptz)
         THEN o.last_rejection_code
       ELSE 'staged-unlinked' END AS reason) held
     WHERE c.account_id=$1 AND c.provider_key='tcgplayer' AND c.status='active'
       AND ($2::text IS NULL OR c.connection_id=$2)
       AND o.status IN ('pending','in-flight') AND held.reason = ANY($3::text[])
     GROUP BY held.reason, reconnect_id ORDER BY reconnect_id`,
    [
      scope.accountId,
      scope.connectionId ?? null,
      stagedHoldReasons.map((reason) => `staged-${reason}`),
      new Date().toISOString(),
    ],
  );
  return stagedHoldReasons
    .flatMap((reason) => {
      return result.rows
        .filter((row) => row.reason === `staged-${reason}`)
        .map((row) => ({ reason, listings: row.listings, reconnectId: row.reconnect_id }));
    })
    .sort((a, b) => mostUrgentFirst(a.reason, b.reason) || b.listings - a.listings);
}

/** Everything keeping a seller's TCGplayer listings from changing, with what only they can clear first. */
export async function readSellerHolds(
  db: PgQueryable,
  scope: { accountId: string; connectionId?: string },
): Promise<readonly (StagedHold & Readonly<{ reason: string }>)[]> {
  const [staged, unconfirmed, raises] = await Promise.all([
    readStagedHolds(db, scope),
    readUnconfirmedHolds(db, scope),
    readRaiseHolds(db, scope),
  ]);
  const holds = [
    ...staged.map((hold) => ({ reason: hold.reason, ...mapStagedHold(hold) })),
    ...unconfirmed.map((hold) => ({ reason: hold.reason, ...unconfirmedHold(hold) })),
  ].sort((a, b) => mostUrgentFirst(a.reason, b.reason) || b.heldListings - a.heldListings);
  // A raise that waits stops nothing else, so what does stop the seller's listings comes before it.
  const blocking = holds.filter((hold) => needsSeller(hold.reason)).length;
  return raises.length ? [...holds.slice(0, blocking), ...raises, ...holds.slice(blocking)] : holds;
}

/** Quantities waiting to go up. What holds them is read now, so a hold that ended is not shown until the next claim. */
async function readRaiseHolds(db: PgQueryable, scope: { accountId: string; connectionId?: string }) {
  const waiting = await db.query<{ connection_id: string; listings: number }>(
    `SELECT o.connection_id, count(DISTINCT o.listing_id)::int AS listings
     FROM channel_connections c JOIN channel_outbound_operations o USING (connection_id)
     WHERE c.account_id=$1 AND c.provider_key='tcgplayer' AND c.status='active'
       AND ($2::text IS NULL OR c.connection_id=$2)
       AND o.status='pending' AND o.last_rejection_code=$3
     GROUP BY o.connection_id ORDER BY o.connection_id`,
    [scope.accountId, scope.connectionId ?? null, heldRaiseReason],
  );
  const holds = [];
  for (const { connection_id, listings } of waiting.rows) {
    const hold = await readRaiseHold(db, connection_id, new Date());
    if (hold) holds.push({ reason: hold.reason, ...raiseHold(hold.reason, listings) });
  }
  return holds;
}

function mostUrgentFirst(a: string, b: string): number {
  return urgency(b) - urgency(a);
}

/** What the seller must clear, then what stops every listing, then what stops only some. */
function urgency(reason: string): number {
  if (needsSeller(reason)) return 2;
  return connectionWideStagedHolds.some((wide) => wide === reason) ? 1 : 0;
}
