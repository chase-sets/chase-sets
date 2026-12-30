import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** The reason of an order that ends because the bank gave its whole payment back to the buyer before it shipped. */
export const PAYMENT_DISPUTE_LOST_REASON = "payment-dispute-lost";

/**
 * What Payments knows of a lost dispute: the bank returned the whole payment, balance used included, or only a part of
 * it, or the outcome is not lost after all.
 */
export type ReadLostPaymentCoverage = (
  order: Readonly<{ orderId: string; paymentId: string }>,
) => Promise<"whole" | "part" | "not-lost">;

export type LostDisputeCancellationResult = Readonly<{
  checked: number;
  cancelled: number;
  /** Orders of a payment that was returned only in part. Staff decide them. */
  keptForStaff: readonly string[];
  /** Orders whose payment gives no clear answer yet. The next pass asks again. */
  waiting: readonly string[];
  failed: number;
}>;

type Candidate = Readonly<{
  order_id: string;
  payment_id: string;
  packing_started_at: string | null;
}>;

/** A parcel's scan has this long to reach Ordering before the outcome of a dispute cancels its order. */
const SETTLE_MS = 5 * 60 * 1000;

/**
 * Paid orders that have not left the seller, whose payment has a lost dispute and no open one. An order whose shipment
 * Ordering has not heard of yet waits. Outcomes from before `from` are left to staff.
 */
const candidateSql = `SELECT
       page.order_id,
       MIN(dispute.payment_id) AS payment_id,
       CASE
         WHEN shipment.shipment_status <> 'awaiting-package'
         THEN to_char(COALESCE(shipment.packing_started_at, shipment.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       END AS packing_started_at
     FROM ordering_order_payment_disputes AS dispute
     JOIN ordering_order_pages AS page ON page.order_id = dispute.order_id
     JOIN ordering_fulfillment_cancellation_inputs AS shipment ON shipment.order_id = dispute.order_id
     WHERE dispute.state = 'lost'
       AND dispute.ended_at >= $1::timestamptz
       AND dispute.ended_at <= $2::timestamptz
       AND page.status = 'ready-for-fulfillment'
       AND shipment.shipment_status IN ('awaiting-package', 'packing', 'awaiting-label', 'label-attached')
       AND NOT EXISTS (
         SELECT 1 FROM ordering_order_payment_disputes AS other
         WHERE other.order_id = dispute.order_id AND other.state = 'open'
       )`;
const candidateGroupSql = `GROUP BY page.order_id, shipment.shipment_status, shipment.packing_started_at, shipment.updated_at`;

/** Cancels unshipped orders whose payment was lost in a dispute. No refund follows: the bank already returned it. */
export function createLostDisputeCancellation(
  db: PgQueryable,
  cancel: (
    orderId: string,
    cancellation: Readonly<{ cancelledAt: string; reason: string; packingStartedAt?: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ storedEvents: readonly unknown[] }>>,
) {
  let after: string | null = null;
  return async (
    params: Readonly<{
      from: string;
      now?: string;
      limit?: number;
      readLostPaymentCoverage: ReadLostPaymentCoverage;
    }>,
    context: EventStoreContext,
  ): Promise<LostDisputeCancellationResult> => {
    const now = params.now ?? new Date().toISOString();
    const settled = new Date(Date.parse(now) - SETTLE_MS).toISOString();
    const limit = params.limit ?? 100;
    const { rows } = await db.query<Candidate>(
      `${candidateSql} AND ($3::text IS NULL OR page.order_id > $3)
       ${candidateGroupSql}
       ORDER BY page.order_id
       LIMIT $4`,
      [params.from, settled, after, limit],
    );
    // Orders kept for staff stay in the list, so each pass goes on after the last one and then starts over.
    after = rows.length === limit ? rows.at(-1)!.order_id : null;

    let cancelled = 0;
    let failed = 0;
    const keptForStaff: string[] = [];
    const waiting: string[] = [];
    for (const { order_id: orderId, payment_id: paymentId } of rows) {
      try {
        const coverage = await params.readLostPaymentCoverage({ orderId, paymentId });
        if (coverage !== "whole") {
          (coverage === "part" ? keptForStaff : waiting).push(orderId);
          continue;
        }
        // Asking takes time, so decide from the order as it is now.
        const current = (
          await db.query<Candidate>(`${candidateSql} AND page.order_id = $3 ${candidateGroupSql}`, [
            params.from,
            settled,
            orderId,
          ])
        ).rows[0];
        if (!current) continue;
        const result = await cancel(
          orderId,
          {
            cancelledAt: now,
            reason: PAYMENT_DISPUTE_LOST_REASON,
            ...(current.packing_started_at ? { packingStartedAt: current.packing_started_at } : {}),
          },
          context,
        );
        if (result.storedEvents.length > 0) cancelled += 1;
      } catch {
        failed += 1;
      }
    }
    return { checked: rows.length, cancelled, keptForStaff, waiting, failed };
  };
}
