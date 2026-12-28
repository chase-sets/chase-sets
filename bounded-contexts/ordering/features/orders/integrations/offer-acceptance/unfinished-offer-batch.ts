import type { ChaseSetsEventPayloads } from "@chase-sets/event-core";
import {
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** Creates the orders for every accepted Offer Ordering has recorded for the batch, unless it already did. */
export type OrderAcceptedOfferBatch = (
  db: PgQueryable,
  acceptanceBatchId: string,
  context: EventStoreContext,
) => Promise<void>;

/**
 * Held until the transaction ends by everything that decides whether a batch is ordered, so a late
 * acceptance and the end of its batch cannot both order the same Offer.
 */
export async function lockAcceptedOfferBatch(db: PgQueryable, acceptanceBatchId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `ordering.accepted-offer-batch:${acceptanceBatchId}`,
  ]);
}

/**
 * How many Offers a batch whose sale ended early is ordered with, or null while its sale has not
 * ended early. Read it under the batch's lock.
 */
export async function findEndedOfferBatchSize(db: PgQueryable, acceptanceBatchId: string): Promise<number | null> {
  const { rows } = await db.query<{ offer_count: number }>(
    `SELECT offer_count
     FROM ordering_ended_offer_batches
     WHERE acceptance_batch_id = $1`,
    [acceptanceBatchId],
  );
  return rows[0]?.offer_count ?? null;
}

/**
 * Orders the accepted part of a batch whose sale ended before every Offer in it was accepted.
 * Ordering otherwise waits for the whole batch, and the buyers already accepted would get no order.
 *
 * Ending a batch records how many Offers the sale accepted, so the fact never waits for them: whichever
 * comes last, this fact or an acceptance, orders the batch. An Offer beyond that number gets its own
 * order. A repeated fact finds the batch ended and does nothing.
 *
 * One wait is left, in ordering the batch: for up to 15 minutes after an Offer was accepted, its Listing
 * and stock may still be on their way to Ordering. Nothing would start the batch again once they arrive,
 * so the fact is tried again, and other sales behind it wait too. After that it fails, which holds back
 * only this seller until an operator retries it.
 */
export function buildUnfinishedOfferBatchReactionHandlers(
  db: PgQueryable,
  orderBatch: OrderAcceptedOfferBatch,
): ProjectorHandlerMap {
  return defineProjectorHandlers<ChaseSetsEventPayloads>({
    "checkout.sell-list.checkout-confirmed": async (event, context) => {
      const reactionDb = resolveProjectionDb(context, db);
      for (const { references } of event.data.handoffSummary?.lineOutcomes ?? []) {
        const acceptanceBatchId = references?.unfinishedOfferBatchId;
        const offerIds = references?.offerIds ?? [];
        if (!acceptanceBatchId || offerIds.length === 0) continue;

        await lockAcceptedOfferBatch(reactionDb, acceptanceBatchId);
        const { rows } = await reactionDb.query<{
          offer_id: string;
          acceptance_batch_size: number | null;
          orderable: boolean | null;
        }>(
          `SELECT offer_id, acceptance_batch_size, price_currency_code = 'USD' AS orderable
           FROM ordering_offer_acceptance_inputs
           WHERE acceptance_batch_id = $1`,
          [acceptanceBatchId],
        );
        // Ordering only orders Offers in US dollars, so it must not count or wait for any other.
        const orderable = rows.filter((row) => row.orderable);
        const unorderable = new Set(rows.filter((row) => !row.orderable).map((row) => row.offer_id));
        if (orderable.some((row) => (row.acceptance_batch_size ?? 0) <= orderable.length)) continue;

        const offerCount = new Set(offerIds.filter((offerId) => !unorderable.has(offerId))).size;
        const ended = await reactionDb.query(
          `INSERT INTO ordering_ended_offer_batches (acceptance_batch_id, offer_count, ended_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (acceptance_batch_id) DO NOTHING
           RETURNING acceptance_batch_id`,
          [acceptanceBatchId, offerCount, event.timing.recordedAt],
        );
        if (ended.rows.length > 0 && orderable.length > 0 && orderable.length >= offerCount) {
          await orderBatch(reactionDb, acceptanceBatchId, {
            tenantId: event.tenantId,
            audit: event.audit,
            trace: event.trace,
          });
        }
      }
    },
  });
}
