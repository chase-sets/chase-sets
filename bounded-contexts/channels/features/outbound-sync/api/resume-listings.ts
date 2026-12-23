import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import { readExpectedReconciliationListings } from "../../reconciliation/read-model/source";
import { parseTcgplayerExternalListingId } from "../../tcgplayer-csv/domain/composition";
import {
  OutboundSyncError,
  type OutboundOperationRecord,
  type OutboundSyncRuntimeDependencies,
  type OutboundSyncServices,
} from "../domain/contracts";
import { readStoppedListings, type StoppedListing } from "../read-model/unconfirmed-listings";
import { clearOutboundLane, mapOutboundOperationRow, outboundOperationSqlColumns } from "./store";

type OperationRow = Parameters<typeof mapOutboundOperationRow>[0];

/**
 * Continues TCGplayer listings that stopped because nobody could confirm their last change. Each one waits for a newer
 * read of the seller's Live inventory: a change Live already shows is recorded as applied, and any other is sent again.
 * Issue: https://github.com/chase-sets/chase-sets/issues/13387
 */
export async function resumeUnconfirmedListings(
  dependencies: OutboundSyncRuntimeDependencies,
  enqueueReconciliationRepair: OutboundSyncServices["enqueueReconciliationRepair"],
  now: () => string,
): Promise<number> {
  const failures: unknown[] = [];
  let resumed = 0;
  for (const listing of await readStoppedListings(dependencies.db, now())) {
    try {
      if (await recordShownOnLive(dependencies, listing, now())) resumed += 1;
      else if (listing.due) {
        if (!listing.pending) await sendAgain(listing);
        await clearOutboundLane(dependencies.db, { ...listing, expectedRevision: listing.revision, at: now() });
        resumed += 1;
      }
    } catch (error) {
      failures.push(error);
    }
  }
  // One listing's failure never holds up the others, but the pass still reports it.
  if (failures.length > 0) throw failures[0];
  return resumed;

  async function sendAgain(listing: StoppedListing): Promise<void> {
    const { items, bounded } = await readExpectedReconciliationListings(dependencies.db, {
      connectionId: listing.connectionId,
      channelListingId: listing.channelListingId,
      limit: 1,
    });
    // Nothing is wanted for a listing that is already withdrawn. An unreadable one stays stopped.
    if (!items[0] && bounded)
      throw new OutboundSyncError("stale-fence", "The change wanted for a stopped listing could not be read.");
    if (items[0])
      await enqueueReconciliationRepair({
        ...items[0].desired,
        reconciliationRepairId: `resume-${listing.revision}`,
      });
  }
}

async function recordShownOnLive(
  dependencies: OutboundSyncRuntimeDependencies,
  listing: StoppedListing,
  at: string,
): Promise<boolean> {
  const { proof } = listing;
  const reference = proof && parseTcgplayerExternalListingId(proof.externalListingId);
  if (!proof || !reference || !dependencies.recordOutcome) return false;
  const { recordOutcome } = dependencies;
  return withPgTransaction(dependencies.db, async (db: PgQueryable) => {
    // The lane before its operations, the order every enqueue takes them in.
    const lane = await db.query(
      `SELECT 1 FROM channel_outbound_lanes WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3
         AND blocked_operation_id=$4 AND blocked_reason='outcome-unknown' FOR UPDATE`,
      [listing.connectionId, listing.channelListingId, listing.revision, proof.operationId],
    );
    if (lane.rows.length === 0) throw new OutboundSyncError("stale-fence");
    const operations = await db.query<OperationRow>(
      `SELECT ${outboundOperationSqlColumns} FROM channel_outbound_operations
       WHERE operation_id=$1 AND status='failed' AND terminal_reason='outcome-unknown' FOR UPDATE`,
      [proof.operationId],
    );
    if (!operations.rows[0]) return false;
    const operation = mapOutboundOperationRow(operations.rows[0]);
    const shown = await db.query<{
      total_quantity: number;
      pending_quantity_delta: number;
      price_amount_minor: string | number | null;
      currency: string;
    }>(
      `SELECT total_quantity,pending_quantity_delta,price_amount_minor,currency FROM channel_inventory_snapshot_rows
       WHERE snapshot_id=$1 AND external_key=$2 AND condition_identity=$3`,
      [proof.snapshotId, reference.externalKey, reference.conditionText ?? ""],
    );
    const row = shown.rows[0];
    // TCGplayer keeps a sold-out listing's row at zero, so a missing row proves nothing, not even a withdrawal.
    if (
      !row ||
      !showsChange(operation, {
        quantity: Number(row.total_quantity),
        pendingDelta: Number(row.pending_quantity_delta),
        priceAmountMinor: row.price_amount_minor === null ? null : Number(row.price_amount_minor),
        currency: row.currency,
      })
    )
      return false;
    const link = await recordOutcome(db, operation, {
      kind: "succeeded",
      externalListingId: proof.externalListingId,
    });
    // Chase Sets now wants something else for the listing, so what Live shows settles nothing.
    if (link !== "applied") return false;
    const settled = await db.query(
      `UPDATE channel_outbound_operations SET status='succeeded',terminal_reason=NULL,last_rejection_code=NULL,
         link_write_state='applied',terminal_at=$3,revision=revision+1
       WHERE operation_id=$1 AND revision=$2`,
      [operation.operationId, operation.revision, at],
    );
    if (Number(settled.rowCount ?? 0) !== 1) throw new OutboundSyncError("stale-fence");
    await clearOutboundLane(db, { ...listing, expectedRevision: listing.revision, at });
    return true;
  });
}

/** Whether a row of Live inventory is exactly what the change asked for, with nothing still waiting on it. */
export function showsChange(
  operation: Pick<OutboundOperationRecord, "payload">,
  row: Readonly<{ quantity: number; pendingDelta: number; priceAmountMinor: number | null; currency: string }>,
): boolean {
  if (row.pendingDelta !== 0) return false;
  if (operation.payload.kind === "delist") return row.quantity === 0;
  const { price, quantity } = operation.payload.draft;
  return row.quantity === quantity && row.currency === price.currency && row.priceAmountMinor === price.amountMinor;
}
