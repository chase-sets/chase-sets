import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { UnconfirmedHold } from "../domain/staged-hold";

/** How a TCGplayer change nobody could confirm is followed up: read Live, then send it again if it isn't there. */
export const unconfirmedChanges = {
  /** TCGplayer can take minutes to show a change, so a Live read counts only when it is this much newer. */
  liveReadAfterSeconds: 300,
  /** Live is read ahead of schedule for these listings, at most this often. */
  earlyExportEverySeconds: 1800,
  /** The same change is sent this many times before the seller is asked to look. */
  tries: 3,
  /** After that it is sent once more each time this passes. */
  retryAfterSeconds: 86_400,
} as const;

/**
 * Whether a connection's Live inventory should be read before its next scheduled time: something is waiting for a
 * read, no newer one was asked for, and none was asked for recently. A failed read is tried again, no sooner than that.
 *
 * Two things wait for one: a change nobody could confirm, and a change of a listing whose last one was moved to Live
 * after the newest read. Without that read nobody can tell what the listing now shows, so a sold copy would stay for
 * sale. One read follows each move, whatever else holds the listing.
 */
export function liveExportWantedSql(connectionId: string, at: string): string {
  return `((EXISTS (SELECT 1 FROM channel_outbound_lanes AS waiting
      WHERE waiting.connection_id = ${connectionId} AND waiting.blocked_operation_id IS NOT NULL
        AND waiting.blocked_reason = 'outcome-unknown'
        AND waiting.blocked_at <= ${at} - interval '${unconfirmedChanges.liveReadAfterSeconds} seconds'
        AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS newer
          WHERE newer.connection_id = waiting.connection_id AND newer.status <> 'failed'
            AND newer.enqueued_at >= waiting.blocked_at + interval '${unconfirmedChanges.liveReadAfterSeconds} seconds'))
    OR EXISTS (SELECT 1 FROM channel_outbound_operations AS held
      JOIN channel_sync_run_rows AS moved ON moved.channel_listing_id = held.channel_listing_id
        AND moved.member_kind <> 'refused'
      JOIN channel_sync_runs AS run ON run.run_id = moved.run_id AND run.connection_id = held.connection_id
        AND run.move_attempted_at IS NOT NULL
      WHERE held.connection_id = ${connectionId} AND held.status = 'pending'
        AND held.last_rejection_code = 'staged-liveSnapshot'
        AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS newer
          WHERE newer.connection_id = held.connection_id AND newer.status <> 'failed'
            AND newer.enqueued_at >= run.move_attempted_at)))
    AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS recent
      WHERE recent.connection_id = ${connectionId}
        AND recent.enqueued_at > ${at} - interval '${unconfirmedChanges.earlyExportEverySeconds} seconds'))`;
}

/**
 * Listings whose TCGplayer changes are stopped, for one account (`$1`) or connection (`$2`) when given, and how many
 * times the change wanted now has gone unconfirmed.
 */
const stoppedListings = `stopped AS MATERIALIZED (
    SELECT lane.connection_id,lane.channel_listing_id,lane.revision,lane.blocked_operation_id,lane.blocked_reason,
      lane.blocked_at,link.listing_id,link.external_listing_id,link.publish_state,link.last_desired_state_sequence,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS pending
        WHERE pending.connection_id=lane.connection_id AND pending.channel_listing_id=lane.channel_listing_id
          AND pending.status='pending') AS pending,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS newer
        WHERE newer.connection_id=lane.connection_id AND newer.channel_listing_id=lane.channel_listing_id
          AND newer.status='pending' AND (newer.operation_origin='repush'
            OR newer.source_desired_state_sequence>blocked.source_desired_state_sequence)) AS newer
    FROM channel_outbound_lanes AS lane
    JOIN channel_outbound_operations AS blocked ON blocked.operation_id=lane.blocked_operation_id
    JOIN channel_connections AS connection ON connection.connection_id=lane.connection_id
      AND connection.provider_key='tcgplayer' AND connection.status='active'
    JOIN channels_channel_listing_links AS link ON link.connection_id=lane.connection_id
      AND link.channel_listing_id=lane.channel_listing_id
    WHERE lane.blocked_operation_id IS NOT NULL
      AND ($1::text IS NULL OR connection.account_id=$1) AND ($2::text IS NULL OR connection.connection_id=$2)
  ), tried AS (
    SELECT operation.connection_id,operation.channel_listing_id,count(*)::int AS tries
    FROM channel_outbound_operations AS operation
    JOIN stopped ON stopped.connection_id=operation.connection_id
      AND stopped.channel_listing_id=operation.channel_listing_id
      AND stopped.last_desired_state_sequence=operation.source_desired_state_sequence
    WHERE operation.status='failed' AND operation.terminal_reason='outcome-unknown'
    GROUP BY operation.connection_id,operation.channel_listing_id
  )`;

/**
 * A newer change, or one the seller asked to send again, can always go out. The same one goes out again only when
 * nobody could confirm it, and not while Chase Sets has nothing it may send.
 */
const canContinue =
  "(stopped.newer OR (stopped.blocked_reason='outcome-unknown' AND stopped.publish_state<>'blocked'))";

/**
 * The listings `readUnconfirmedHolds` calls `unconfirmed`, as the queries `stopped`, `tried` and `unconfirmed` of a
 * `WITH`. `$1` is the account and `$2` the connection, or null for all of them.
 */
export const unconfirmedListingsSql = `${stoppedListings}, unconfirmed AS (
    SELECT stopped.connection_id,stopped.listing_id,stopped.blocked_at FROM stopped
    JOIN tried ON tried.connection_id=stopped.connection_id AND tried.channel_listing_id=stopped.channel_listing_id
    WHERE stopped.blocked_reason='outcome-unknown' AND ${canContinue} AND tried.tries>=${unconfirmedChanges.tries}
  )`;

export type StoppedListing = Readonly<{
  connectionId: string;
  channelListingId: string;
  revision: number;
  /** A change is already waiting behind the stopped one, so continuing sends that instead of adding another. */
  pending: boolean;
  /** Whether it may be sent now. A listing that is not due can still be found applied on Live. */
  due: boolean;
  /** Where Live would show a change nobody could confirm, when it is still the change wanted. */
  proof: Readonly<{ operationId: string; externalListingId: string; snapshotId: string }> | null;
}>;

/**
 * Stopped listings whose Live inventory, if they need it, was read after they stopped. Each pass takes a different
 * mix, so listings that keep failing can't hold back the rest.
 */
export async function readStoppedListings(db: PgQueryable, at: string): Promise<readonly StoppedListing[]> {
  const { rows } = await db.query<{
    connection_id: string;
    channel_listing_id: string;
    revision: string | number;
    pending: boolean;
    due: boolean;
    operation_id: string | null;
    external_listing_id: string | null;
    snapshot_id: string | null;
  }>(
    `WITH ${stoppedListings}, live AS (
       SELECT store.connection_id,newest.snapshot_id,newest.captured_at
       FROM (SELECT DISTINCT connection_id FROM stopped) AS store
       CROSS JOIN LATERAL (SELECT snapshot.snapshot_id,snapshot.captured_at FROM channel_inventory_snapshots AS snapshot
         WHERE snapshot.connection_id=store.connection_id AND snapshot.surface='live'
           AND snapshot.captured_at_source IN ('connector-captured','operator-declared')
         ORDER BY snapshot.snapshot_generation DESC LIMIT 1) AS newest
     )
     SELECT stopped.connection_id,stopped.channel_listing_id,stopped.revision,stopped.pending,
       (stopped.newer OR COALESCE(tried.tries,0)<$4 OR stopped.blocked_at<=$3::timestamptz-make_interval(secs=>$5)) AS due,
       wanted.operation_id,stopped.external_listing_id,live.snapshot_id
     FROM stopped
     LEFT JOIN tried ON tried.connection_id=stopped.connection_id
       AND tried.channel_listing_id=stopped.channel_listing_id
     LEFT JOIN live ON live.connection_id=stopped.connection_id
     LEFT JOIN channel_outbound_operations AS wanted ON wanted.operation_id=stopped.blocked_operation_id
       AND wanted.source_desired_state_sequence=stopped.last_desired_state_sequence
       AND stopped.blocked_reason='outcome-unknown'
     WHERE ${canContinue} AND (stopped.blocked_reason<>'outcome-unknown'
       OR live.captured_at>=stopped.blocked_at+make_interval(secs=>$6))
     ORDER BY due DESC,md5(stopped.channel_listing_id||$3::timestamptz::text) LIMIT 200`,
    [
      null,
      null,
      at,
      unconfirmedChanges.tries,
      unconfirmedChanges.retryAfterSeconds,
      unconfirmedChanges.liveReadAfterSeconds,
    ],
  );
  return rows.map((row) => ({
    connectionId: row.connection_id,
    channelListingId: row.channel_listing_id,
    revision: Number(row.revision),
    pending: row.pending,
    due: row.due,
    proof:
      row.operation_id && row.external_listing_id && row.snapshot_id
        ? {
            operationId: row.operation_id,
            externalListingId: row.external_listing_id,
            snapshotId: row.snapshot_id,
          }
        : null,
  }));
}

/** What a seller is waiting on because TCGplayer never confirmed a change. */
export async function readUnconfirmedHolds(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId?: string }>,
): Promise<readonly UnconfirmedHold[]> {
  const { rows } = await db.query<UnconfirmedHold>(
    `WITH ${stoppedListings}
     SELECT CASE WHEN COALESCE(tried.tries,0)<$3 THEN 'checking' ELSE 'unconfirmed' END AS reason,
       count(*)::int AS listings,
       COALESCE((array_agg(DISTINCT fact.item_title) FILTER (WHERE fact.item_title IS NOT NULL))[1:3],'{}') AS titles
     FROM stopped
     LEFT JOIN tried ON tried.connection_id=stopped.connection_id
       AND tried.channel_listing_id=stopped.channel_listing_id
     LEFT JOIN channels_listing_publication_facts AS fact ON fact.listing_id=stopped.listing_id
     WHERE stopped.blocked_reason='outcome-unknown' AND ${canContinue}
     GROUP BY reason ORDER BY reason`,
    [scope.accountId, scope.connectionId ?? null, unconfirmedChanges.tries],
  );
  return rows;
}
