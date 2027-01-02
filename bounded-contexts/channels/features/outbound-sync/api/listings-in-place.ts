import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  stagedLiveBasisFutureSkewSeconds,
  stagedLiveBasisMaxAgeSeconds,
} from "../../connector-feed/domain/staged-live-basis";
import { parseTcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import type { ExtensionLiveChange } from "../../tcgplayer-csv/domain/contracts";
import type { OutboundOperationRecord } from "../domain/contracts";
import { showsChange } from "./resume-listings";

/** The Live export that showed a listing exactly as Chase Sets wants it, so nothing had to be sent. */
export type InPlaceEvidence = Readonly<{ snapshotId: string; externalListingId: string; capturedAt: string }>;

/** A listing an export showed in place, and when a run before that export last put something on TCGplayer for it. */
export type ListingInPlace = ExtensionLiveChange & Readonly<{ provenAt: string; writtenAt: string | null }>;

/**
 * When a run last put, or may have put, something on TCGplayer. An export from before then no longer shows it. The
 * extension's clock dates the export and may run ahead of the server's, so an export counts as later only past that.
 */
const writtenAtSql = "GREATEST(run.upload_attempted_at,run.move_attempted_at)";

/**
 * Whether the newest Live export already shows what this change asks for. Null when it doesn't, when it says nothing
 * of the listing, when it is too old to tell, or when Chase Sets may have uploaded something for the listing since.
 */
export async function readInPlaceEvidence(
  db: PgQueryable,
  operation: Pick<OutboundOperationRecord, "connectionId" | "channelListingId" | "payload">,
  at: string,
): Promise<InPlaceEvidence | null> {
  const link = await db.query<{ external_listing_id: string | null }>(
    `SELECT external_listing_id FROM channels_channel_listing_links
     WHERE connection_id=$1 AND channel_listing_id=$2`,
    [operation.connectionId, operation.channelListingId],
  );
  const externalListingId = link.rows[0]?.external_listing_id ?? null;
  const listed = externalListingId === null ? null : parseTcgplayerExternalListingId(externalListingId);
  if (externalListingId === null || !listed) return null;
  const shown = await db.query<{
    snapshot_id: string;
    captured_at: Date | string;
    total_quantity: number;
    pending_quantity_delta: number;
    price_amount_minor: string | number | null;
    currency: string;
  }>(
    `SELECT live.snapshot_id,live.captured_at,shown.total_quantity,shown.pending_quantity_delta,
       shown.price_amount_minor,shown.currency
     FROM (SELECT snapshot_id,captured_at,captured_at_source FROM channel_inventory_snapshots
           WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='live'
           ORDER BY snapshot_generation DESC LIMIT 1) AS live
     JOIN channel_inventory_snapshot_rows AS shown ON shown.snapshot_id=live.snapshot_id
       AND shown.external_key=$3 AND shown.condition_identity=$4
     WHERE live.captured_at_source IN ('connector-captured','operator-declared')
       AND live.captured_at BETWEEN $5::timestamptz-make_interval(secs=>$6) AND $5::timestamptz+make_interval(secs=>$7)
       AND NOT EXISTS (SELECT 1 FROM channel_sync_run_rows AS member
         JOIN channel_sync_runs AS run ON run.run_id=member.run_id
         WHERE member.channel_listing_id=$2 AND member.member_kind<>'refused' AND run.connection_id=$1
           AND ${writtenAtSql}>=live.captured_at-make_interval(secs=>$7))`,
    [
      operation.connectionId,
      operation.channelListingId,
      listed.externalKey,
      listed.conditionText ?? "",
      at,
      stagedLiveBasisMaxAgeSeconds,
      stagedLiveBasisFutureSkewSeconds,
    ],
  );
  const row = shown.rows[0];
  if (
    !row ||
    !showsChange(operation, {
      quantity: Number(row.total_quantity),
      pendingDelta: Number(row.pending_quantity_delta),
      priceAmountMinor: row.price_amount_minor === null ? null : Number(row.price_amount_minor),
      currency: row.currency,
    })
  )
    return null;
  return { snapshotId: row.snapshot_id, externalListingId, capturedAt: new Date(row.captured_at).toISOString() };
}

export async function recordInPlaceEvidence(
  db: PgQueryable,
  operationId: string,
  evidence: InPlaceEvidence,
): Promise<void> {
  await db.query(
    `UPDATE channel_outbound_operations
     SET in_place_snapshot_id=$2,in_place_external_listing_id=$3,in_place_at=$4
     WHERE operation_id=$1`,
    [operationId, evidence.snapshotId, evidence.externalListingId, evidence.capturedAt],
  );
}

/**
 * Each listing whose newest state on TCGplayer was found in place, with the values the export showed. A listing Chase
 * Sets uploaded something for since then is left to its run. Returns null past `maxRows` listings.
 */
export async function readListingsInPlace(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; maxRows: number }>,
): Promise<readonly ListingInPlace[] | null> {
  const { rows } = await db.query<{
    channel_listing_id: string;
    external_listing_id: string;
    at: Date | string;
    price_amount_minor: string;
    quantity: number;
    written_at: Date | string | null;
  }>(
    `SELECT DISTINCT ON (found.channel_listing_id) found.channel_listing_id,
       found.in_place_external_listing_id AS external_listing_id,found.in_place_at AS at,
       COALESCE(found.payload#>>'{draft,price,amountMinor}',found.payload#>>'{delist,lastPublishedPrice,amountMinor}')
         AS price_amount_minor,
       COALESCE((found.payload#>>'{draft,quantity}')::integer,0) AS quantity,
       (SELECT max(COALESCE(${writtenAtSql},run.updated_at)) FROM channel_sync_run_rows AS member
        JOIN channel_sync_runs AS run ON run.run_id=member.run_id
        WHERE member.channel_listing_id=found.channel_listing_id AND member.member_kind<>'refused'
          AND run.connection_id=$1 AND (run.state='applied' OR run.move_attempted_at IS NOT NULL)) AS written_at
     FROM channel_outbound_operations AS found
     WHERE found.connection_id=$1 AND found.in_place_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM channel_sync_run_rows AS member
         JOIN channel_sync_runs AS run ON run.run_id=member.run_id
         WHERE member.channel_listing_id=found.channel_listing_id AND member.member_kind<>'refused'
           AND run.connection_id=$1 AND (run.state='applied' OR run.move_attempted_at IS NOT NULL)
           AND COALESCE(${writtenAtSql},run.updated_at)>=found.in_place_at-make_interval(secs=>$3))
     ORDER BY found.channel_listing_id,found.in_place_at DESC,found.source_desired_state_sequence DESC,
       found.operation_id DESC LIMIT $2`,
    [input.connectionId, input.maxRows + 1, stagedLiveBasisFutureSkewSeconds],
  );
  if (rows.length > input.maxRows) return null;
  return rows.map((row) => ({
    channelListingId: row.channel_listing_id,
    materialIdentity: row.external_listing_id,
    provenAt: new Date(row.at).toISOString(),
    priceAmountMinor: Number(row.price_amount_minor),
    quantity: Number(row.quantity),
    writtenAt: row.written_at === null ? null : new Date(row.written_at).toISOString(),
  }));
}
