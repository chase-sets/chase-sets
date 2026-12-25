import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * How many times a reserved refund is submitted to the payment processor before it is parked
 * for an operator. Bounds automatic retries of a refund that keeps failing, while still
 * surviving a processor outage that recovers within the window.
 */
export const MAX_REFUND_EFFECT_ATTEMPTS = 24;

const refundEffectTables = ["payments_order_cancellation_refund_effects", "payments_support_refund_effects"] as const;

/** The effect row that reserved a refund: a refund id belongs to at most one effect, on one order. */
export type RefundEffectReference = Readonly<{ orderId: string; refundId: string }>;

/** Marks the effect waiting on this refund as handed to the payment processor, for the amount that was sent. */
export async function recordRefundEffectSubmitted(
  db: PgQueryable,
  effect: RefundEffectReference & Readonly<{ amount: string; now: string }>,
): Promise<void> {
  for (const table of refundEffectTables) {
    await db.query(
      `UPDATE ${table}
       SET requested_amount = $3,
           status = 'refund-requested',
           failure_message = NULL,
           updated_at = $4
       WHERE order_id = $1
         AND refund_id = $2
         AND status = 'processing'`,
      [effect.orderId, effect.refundId, effect.amount, effect.now],
    );
  }
}

/**
 * Counts a submission that did not complete on the effect waiting on this refund. The count is
 * written outside any projection transaction, so it survives the failure it records. Returns the
 * attempts so far, or null when no effect is waiting on this refund.
 */
export async function recordRefundEffectAttemptFailed(
  db: PgQueryable,
  effect: RefundEffectReference & Readonly<{ failureMessage: string; now: string }>,
): Promise<number | null> {
  let attempts: number | null = null;
  for (const table of refundEffectTables) {
    const result = await db.query<{ attempts: number | string }>(
      `UPDATE ${table}
       SET attempts = attempts + 1,
           failure_message = $3,
           updated_at = $4
       WHERE order_id = $1
         AND refund_id = $2
         AND status = 'processing'
       RETURNING attempts`,
      [effect.orderId, effect.refundId, effect.failureMessage, effect.now],
    );
    for (const row of result.rows) {
      attempts = Math.max(attempts ?? 0, Number(row.attempts));
    }
  }
  return attempts;
}

/** Parks the effect waiting on this refund for an operator. A parked effect is never submitted or claimed again. */
export async function parkRefundEffect(
  db: PgQueryable,
  effect: RefundEffectReference & Readonly<{ failureMessage: string; now: string }>,
): Promise<void> {
  for (const table of refundEffectTables) {
    await db.query(
      `UPDATE ${table}
       SET status = 'manual-review',
           failure_message = $3,
           updated_at = $4
       WHERE order_id = $1
         AND refund_id = $2
         AND status = 'processing'`,
      [effect.orderId, effect.refundId, effect.failureMessage, effect.now],
    );
  }
}
