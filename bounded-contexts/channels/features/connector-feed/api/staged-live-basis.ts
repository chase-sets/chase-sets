import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { tcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import { resolveStagedLiveBasis, type StagedLiveBasis } from "../domain/staged-live-basis";

type BasisMember = Readonly<{ channelListingId: string; externalListingId: string | null }>;

/** The SKU key and condition a seller's publication link names, or null for anything that is not one. */
function listingKeyOf(
  externalListingId: string,
): Readonly<{ externalKey: string; conditionText: string | null }> | null {
  const match = /^tcgplayer:(\d+):/.exec(externalListingId);
  if (!match) return null;
  const keyLength = Number(match[1]);
  const keyStart = match[0].length;
  const externalKey = externalListingId.slice(keyStart, keyStart + keyLength);
  const rest = externalListingId.slice(keyStart + keyLength);
  const condition = /^:(\d+):/.exec(rest);
  if (!condition) return null;
  const conditionText = rest.slice(condition[0].length);
  const resolved = conditionText === "" ? null : conditionText;
  return tcgplayerExternalListingId(externalKey, resolved) === externalListingId
    ? { externalKey, conditionText: resolved }
    : null;
}

/**
 * Each member's Live basis for a sparse Staged inventory, and the price Chase Sets itself last proved in Staged or on
 * Live for the listing. Read-only, inside the caller's authorized transaction; it never reserves or writes.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export async function readStagedLiveBasis(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; at: string; members: readonly BasisMember[] }>,
): Promise<ReadonlyMap<string, Readonly<{ liveBasis: StagedLiveBasis; chaseSetsPriceAmountMinor: number | null }>>> {
  const listingIds = input.members.map((member) => member.channelListingId);
  const snapshot = (
    await db.query<{ snapshot_id: string; captured_at: Date | string }>(
      `SELECT snapshot_id, captured_at FROM channel_inventory_snapshots
       WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='live'
       ORDER BY snapshot_generation DESC LIMIT 1`,
      [input.connectionId],
    )
  ).rows[0];
  const capturedAt = snapshot ? new Date(snapshot.captured_at).toISOString() : null;
  const keys = new Map<string, Readonly<{ externalKey: string; conditionText: string | null }>>();
  for (const member of input.members) {
    const key = member.externalListingId === null ? null : listingKeyOf(member.externalListingId);
    if (key) keys.set(member.channelListingId, key);
  }
  const rows = new Map<
    string,
    Readonly<{
      totalQuantity: number;
      pendingQuantityDelta: number;
      priceAmountMinor: number | null;
      referenceColumns: Readonly<Record<string, string>>;
    }>
  >();
  if (snapshot && keys.size) {
    const found = await db.query<{
      external_key: string;
      condition_text: string | null;
      total_quantity: number;
      pending_quantity_delta: number;
      price_amount_minor: string | null;
      reference_columns: Record<string, string>;
    }>(
      `SELECT external_key, condition_text, total_quantity, pending_quantity_delta,
              price_amount_minor::text AS price_amount_minor, reference_columns
       FROM channel_inventory_snapshot_rows
       WHERE snapshot_id=$1 AND connection_id=$2 AND surface='live' AND external_key = ANY($3::text[])`,
      [snapshot.snapshot_id, input.connectionId, [...new Set([...keys.values()].map((key) => key.externalKey))]],
    );
    for (const row of found.rows)
      rows.set(tcgplayerExternalListingId(row.external_key, row.condition_text), {
        totalQuantity: row.total_quantity,
        pendingQuantityDelta: row.pending_quantity_delta,
        priceAmountMinor: row.price_amount_minor === null ? null : Number(row.price_amount_minor),
        referenceColumns: row.reference_columns,
      });
  }
  // A Chase Sets move published the listing's staged row after the snapshot was taken, so the snapshot no longer
  // shows Live for it; the listing waits for the next Live export.
  const moved = new Set(
    capturedAt === null || !listingIds.length
      ? []
      : (
          await db.query<{ channel_listing_id: string }>(
            `SELECT DISTINCT r.channel_listing_id FROM channel_sync_run_rows r
             JOIN channel_sync_runs s ON s.run_id=r.run_id
             WHERE r.channel_listing_id = ANY($1::text[]) AND r.member_kind <> 'refused' AND s.connection_id=$2
               AND s.move_attempted_at IS NOT NULL AND s.move_attempted_at >= $3::timestamptz`,
            [listingIds, input.connectionId, capturedAt],
          )
        ).rows.map((row) => row.channel_listing_id),
  );
  // The newest connector run that attempted an upload for each listing. Only a proven one names a price Chase Sets
  // itself left in Staged; an unproven one names none, so a staged price can only be ours when it was proven.
  const own = new Map<string, number | null>();
  if (listingIds.length) {
    const runs = await db.query<{
      channel_listing_id: string;
      state: string;
      target_price_amount_minor: string | null;
    }>(
      `SELECT DISTINCT ON (r.channel_listing_id) r.channel_listing_id, s.state,
              r.target_price_amount_minor::text AS target_price_amount_minor
       FROM channel_sync_run_rows r JOIN channel_sync_runs s ON s.run_id=r.run_id
       WHERE r.channel_listing_id = ANY($1::text[]) AND r.member_kind='composed' AND s.connection_id=$2
         AND s.basis_kind='connector-readback' AND s.upload_attempted_at IS NOT NULL
       ORDER BY r.channel_listing_id, s.sequence DESC, s.run_id DESC`,
      [listingIds, input.connectionId],
    );
    for (const row of runs.rows)
      own.set(
        row.channel_listing_id,
        ["staged-applied", "awaiting-live-verification", "applied"].includes(row.state) &&
          row.target_price_amount_minor !== null
          ? Number(row.target_price_amount_minor)
          : null,
      );
  }
  const result = new Map<string, Readonly<{ liveBasis: StagedLiveBasis; chaseSetsPriceAmountMinor: number | null }>>();
  for (const member of input.members) {
    const listing = member.externalListingId;
    result.set(member.channelListingId, {
      liveBasis:
        listing === null || !keys.has(member.channelListingId)
          ? { state: "missing" }
          : resolveStagedLiveBasis({
              snapshot: capturedAt === null ? null : { capturedAt },
              at: input.at,
              movedSinceCapture: moved.has(member.channelListingId),
              row: rows.get(listing) ?? null,
            }),
      chaseSetsPriceAmountMinor: own.get(member.channelListingId) ?? null,
    });
  }
  return result;
}
