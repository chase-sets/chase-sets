import { createCheckpointKey, projectionGroupRowsIncompleteSql } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { SupportOrderRefundBasis } from "../domain/order-refund";

const orderRefundSourceProjection = "support-order-refund-source-projection";
export const orderRefundSourceCheckpointKeys = ["ordering", "payments"].map((sourceContextName) =>
  createCheckpointKey({ projectionName: orderRefundSourceProjection, sourceContextName, subscriptionVersion: 1 }),
);

type OrderRefundRow = Readonly<{
  refund_unknown: boolean;
  line_ids: readonly string[] | null;
  item_subtotal_amount: string | null;
  sales_tax_amount: string | null;
  taxable_amount: string | null;
  paid_amount: string | null;
  refunded_amount: string | null;
}>;

/**
 * What the buyer paid for the order and what was refunded. It is null for an order whose own events are too old to
 * say, and "unknown" while the rows can miss an amount: before their first replay, during a rebuild, after a crash
 * emptied them, or while the order or its payment is stopped at an event. One statement, so the rows and their state
 * are read together.
 */
export async function getSupportOrderRefundBasis(
  db: PgQueryable,
  orderId: string,
): Promise<SupportOrderRefundBasis | null | "unknown"> {
  const result = await db.query<OrderRefundRow>(
    `SELECT
       source.line_ids,
       source.item_subtotal_amount::text AS item_subtotal_amount,
       source.sales_tax_amount::text AS sales_tax_amount,
       COALESCE(source.taxable_amount, source.item_subtotal_amount)::text AS taxable_amount,
       COALESCE(payment.paid_amount, source.total_amount)::text AS paid_amount,
       COALESCE(payment.refunded_amount, 0)::numeric(12,2)::text AS refunded_amount,
       source.order_id IS NULL
       OR ${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })}
       OR EXISTS (
         SELECT 1
         FROM event_projection_blocked_streams AS stopped
         WHERE stopped.projection_key = ANY($4::text[])
           AND stopped.state IN ('blocked', 'retrying')
           AND (
             stopped.stream_id = 'ordering.order-' || $1
             OR stopped.stream_id IN (
               SELECT 'payments.payment-' || known.payment_id
               FROM support_order_refund_payments AS known
               WHERE known.order_id = $1
             )
           )
       ) AS refund_unknown
     FROM (SELECT 1) AS one
     LEFT JOIN support_order_refund_sources AS source ON source.order_id = $1
     LEFT JOIN LATERAL (
       SELECT candidate.paid_amount, candidate.refunded_amount
       FROM support_order_refund_payments AS candidate
       WHERE candidate.order_id = $1 AND candidate.captured_at IS NOT NULL
       ORDER BY candidate.captured_at DESC, candidate.payment_id DESC
       LIMIT 1
     ) AS payment ON true`,
    [orderId, "platform-operations", orderRefundSourceProjection, orderRefundSourceCheckpointKeys],
  );
  const row = result.rows[0];
  if (!row) throw new Error("The order refund read returned no row.");
  if (row.refund_unknown) return "unknown";
  if (
    !row.line_ids?.length ||
    row.item_subtotal_amount === null ||
    row.sales_tax_amount === null ||
    row.taxable_amount === null ||
    row.paid_amount === null ||
    row.refunded_amount === null
  )
    return null;
  return {
    lineIds: row.line_ids,
    itemSubtotalAmount: row.item_subtotal_amount,
    salesTaxAmount: row.sales_tax_amount,
    taxableAmount: row.taxable_amount,
    paidAmount: row.paid_amount,
    refundedAmount: row.refunded_amount,
  };
}
