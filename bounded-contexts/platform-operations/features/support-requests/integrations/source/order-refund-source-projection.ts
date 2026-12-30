import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { centsToMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";

export type SupportOrderRefundSourceContext = "ordering" | "payments";

type Fact = Readonly<Record<string, unknown>>;

/**
 * Records what the buyer paid for each order and what was refunded, so that Support can state a full refund.
 * Older facts lack some amounts. Those stay null, and Support then keeps the rule it had for them.
 */
export function buildSupportOrderRefundSourceProjectionHandlers(
  db: PgQueryable,
  sourceContextName: SupportOrderRefundSourceContext,
): ProjectorHandlerMap {
  if (sourceContextName === "ordering") {
    return { "ordering.order.created": async (event) => recordOrder(db, event.data) };
  }
  return {
    "payments.payment-created": async (event) => {
      const payment: Fact = event.data;
      for (const orderId of orderIds(payment)) {
        await db.query(
          `INSERT INTO support_order_refund_payments (payment_id, order_id, paid_amount)
           VALUES ($1, $2, $3)
           ON CONFLICT (payment_id, order_id) DO UPDATE SET paid_amount = EXCLUDED.paid_amount`,
          [payment.paymentId, orderId, orderAmount(payment.orderRefundCaps, orderId)],
        );
      }
    },
    "payments.payment-captured": async (event) => {
      const payment: Fact = event.data;
      for (const orderId of orderIds(payment)) {
        await db.query(
          `INSERT INTO support_order_refund_payments (payment_id, order_id, captured_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (payment_id, order_id) DO UPDATE SET captured_at = EXCLUDED.captured_at`,
          [payment.paymentId, orderId, payment.capturedAt],
        );
      }
    },
    "payments.payment-refunded": async (event) => {
      const payment: Fact = event.data;
      for (const orderId of orderIds(payment)) {
        // The amounts are totals per order over every refund so far, not only this one.
        const refunded = orderAmount(payment.refundedOrderAmounts, orderId);
        if (refunded === null) continue;
        await db.query(
          `INSERT INTO support_order_refund_payments (payment_id, order_id, refunded_amount)
           VALUES ($1, $2, $3)
           ON CONFLICT (payment_id, order_id) DO UPDATE SET refunded_amount = EXCLUDED.refunded_amount`,
          [payment.paymentId, orderId, refunded],
        );
      }
    },
  };
}

async function recordOrder(db: PgQueryable, order: Fact) {
  const lines = Array.isArray(order.lines) ? order.lines : [];
  const lineIds = lines.map((line: Fact | null) => line?.lineId).filter((id) => typeof id === "string");
  const taxSnapshot = record(order.taxSnapshot);
  await db.query(
    `INSERT INTO support_order_refund_sources (
       order_id, line_ids, item_subtotal_amount, sales_tax_amount, taxable_amount, total_amount
     ) VALUES ($1, $2::jsonb, $3, $4, $5, $6)
     ON CONFLICT (order_id) DO UPDATE
     SET line_ids = EXCLUDED.line_ids,
         item_subtotal_amount = EXCLUDED.item_subtotal_amount,
         sales_tax_amount = EXCLUDED.sales_tax_amount,
         taxable_amount = EXCLUDED.taxable_amount,
         total_amount = EXCLUDED.total_amount`,
    [
      order.orderId,
      JSON.stringify(lineIds),
      money(order.itemSubtotalAmount),
      money(order.salesTaxAmount),
      money(taxSnapshot?.taxableAmount),
      money(order.totalAmount),
    ],
  );
}

function record(value: unknown): Fact | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? { ...value } : null;
}

function orderIds(payment: Fact): readonly string[] {
  return Array.isArray(payment.orderIds) ? payment.orderIds.filter((id) => typeof id === "string") : [];
}

function orderAmount(entries: unknown, orderId: string): string | null {
  if (!Array.isArray(entries)) return null;
  return money(entries.map(record).find((entry) => entry?.orderId === orderId)?.amount);
}

function money(value: unknown): string | null {
  const cents = typeof value === "string" ? tryMoneyToCents(value) : null;
  return cents === null || cents < 0n ? null : centsToMoneyAmount(cents);
}
