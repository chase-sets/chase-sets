import type { ChaseSetsEventPayloads } from "@chase-sets/event-core";
import {
  createTransientProjectionError,
  defineProjectorHandlers,
  resolveProjectionDb,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { OrderingDomainError } from "../../domain/common";

const acceptedOfferWaitMs = 15 * 60 * 1000;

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
 * Orders the accepted part of a batch whose sale ended before every Offer in it was accepted.
 * Ordering otherwise waits for the whole batch, and the buyers already accepted would get no order.
 *
 * Ending a batch lowers the recorded size of its Offers to how many Ordering has. That marks it as
 * ordered: a repeated fact finds the batch whole and does nothing, and an Offer that arrives afterwards
 * still carries the larger size, so it is ordered on its own. An accepted Offer Ordering still lacks
 * after the wait is left to that rule. With no Offer recorded there is nothing to mark, and Offers
 * arriving later would wait for the whole batch unseen. The fact then fails, which holds back only this
 * seller's later sales here until an operator retries it. Waiting on would hold back every seller's.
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
        const { rows } = await reactionDb.query<{ offer_id: string; acceptance_batch_size: number | null }>(
          `SELECT offer_id, acceptance_batch_size
           FROM ordering_offer_acceptance_inputs
           WHERE acceptance_batch_id = $1`,
          [acceptanceBatchId],
        );
        const recorded = new Set(rows.map((row) => row.offer_id));
        const missing = offerIds.filter((offerId) => !recorded.has(offerId));
        if (missing.length > 0 && Date.now() - Date.parse(event.timing.recordedAt) <= acceptedOfferWaitMs) {
          throw createTransientProjectionError(`Waiting for accepted Offer ${missing[0]} of an unfinished batch.`);
        }
        if (rows.length === 0) {
          throw new OrderingDomainError(`Accepted Offer ${missing[0]} is not available in Ordering.`);
        }
        if (rows.some((row) => (row.acceptance_batch_size ?? 0) <= rows.length)) continue;

        await reactionDb.query(
          `UPDATE ordering_offer_acceptance_inputs
           SET acceptance_batch_size = $2
           WHERE acceptance_batch_id = $1`,
          [acceptanceBatchId, rows.length],
        );
        await orderBatch(reactionDb, acceptanceBatchId, {
          tenantId: event.tenantId,
          audit: event.audit,
          trace: event.trace,
        });
      }
    },
  });
}
