import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { SUPPORT_CANCEL_ORDER_REASON } from "../integrations/support-cancellation/support-cancellation-reaction";

/** Whether Payments has completed refunds for an order's whole share of its payment. */
export type ReadOrderRefundedInFull = (order: Readonly<{ orderId: string; paymentId: string }>) => Promise<boolean>;

export type RefundedOrderCancellationResult = Readonly<{
  checked: number;
  cancelled: number;
  /** Orders that were refunded only in part. They go on as before. */
  kept: number;
  failed: number;
}>;

type Candidate = Readonly<{ order_id: string; payment_id: string }>;

/** What the seller did just before the refund completed has this long to reach Ordering. */
const SETTLE_MS = 60_000;

/** Paid orders with a completed refund whose shipment nobody has started to pack. */
const candidateSql = `SELECT page.order_id, MIN(refund.payment_id) AS payment_id
     FROM ordering_order_refund_totals AS total
     JOIN ordering_order_pages AS page ON page.order_id = total.order_id
     JOIN ordering_order_refund_timeline_pages AS refund ON refund.order_id = total.order_id AND refund.status = 'issued'
     JOIN ordering_fulfillment_cancellation_inputs AS shipment ON shipment.order_id = total.order_id
     WHERE total.refunded_amount > 0
       AND total.refunded_at <= $1::timestamptz
       AND page.status = 'ready-for-fulfillment'
       AND shipment.shipment_status = 'awaiting-package'
       AND shipment.package_status = 'awaiting-package'
       AND shipment.package_prepared_at IS NULL
       AND shipment.cancelled_at IS NULL`;

/**
 * Cancels orders whose whole payment was refunded before the seller packed them, so that nobody ships them and their
 * stock is free again. The refund is complete by then, so Payments finds nothing left to refund for the cancellation.
 */
export function createRefundedOrderCancellation(
  db: PgQueryable,
  cancel: (
    orderId: string,
    cancellation: Readonly<{ cancelledAt: string; reason: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ storedEvents: readonly unknown[] }>>,
) {
  let after: string | null = null;
  return async (
    params: Readonly<{ now?: string; limit?: number; readOrderRefundedInFull: ReadOrderRefundedInFull }>,
    context: EventStoreContext,
  ): Promise<RefundedOrderCancellationResult> => {
    const now = params.now ?? new Date().toISOString();
    const settled = new Date(Date.parse(now) - SETTLE_MS).toISOString();
    const limit = params.limit ?? 100;
    const { rows } = await db.query<Candidate>(
      `${candidateSql} AND ($2::text IS NULL OR page.order_id > $2)
       GROUP BY page.order_id
       ORDER BY page.order_id
       LIMIT $3`,
      [settled, after, limit],
    );
    // Orders refunded in part stay in the list, so each pass goes on after the last one and then starts over.
    after = rows.length === limit ? rows.at(-1)!.order_id : null;

    let cancelled = 0;
    let kept = 0;
    let failed = 0;
    for (const { order_id: orderId, payment_id: paymentId } of rows) {
      try {
        if (!(await params.readOrderRefundedInFull({ orderId, paymentId }))) {
          kept += 1;
          continue;
        }
        // Asking takes time, so decide from the order as it is now.
        const current = await db.query<Candidate>(`${candidateSql} AND page.order_id = $2 GROUP BY page.order_id`, [
          settled,
          orderId,
        ]);
        if (current.rows.length === 0) continue;
        const result = await cancel(orderId, { cancelledAt: now, reason: SUPPORT_CANCEL_ORDER_REASON }, context);
        if (result.storedEvents.length > 0) cancelled += 1;
      } catch {
        failed += 1;
      }
    }
    return { checked: rows.length, cancelled, kept, failed };
  };
}
