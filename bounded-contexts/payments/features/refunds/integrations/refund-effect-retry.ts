import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { PaymentsDomainError } from "../../../support/runtime-support/common";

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
 * Marks the effect waiting on this refund as handed to the payment processor once the processor is
 * known to hold the refund, whether the effect was still in progress or parked for an operator.
 */
export async function recordRefundEffectAtProcessor(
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
         AND status IN ('processing', 'manual-review')`,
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

/** Parks the effect waiting on this refund for an operator. A parked effect is not submitted or claimed until it is resumed. */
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

/** Puts the parked effect waiting on this refund back in progress when an operator resumes the refund. */
export async function resumeParkedRefundEffect(
  db: PgQueryable,
  effect: RefundEffectReference & Readonly<{ now: string }>,
): Promise<void> {
  for (const table of refundEffectTables) {
    await db.query(
      `UPDATE ${table}
       SET status = 'processing',
           failure_message = NULL,
           updated_at = $3
       WHERE order_id = $1
         AND refund_id = $2
         AND status = 'manual-review'`,
      [effect.orderId, effect.refundId, effect.now],
    );
  }
}

/** The code of a refund reservation that came before its payment could take one; the same request succeeds later. */
export const REFUND_PAYMENT_NOT_READY = "refund_payment_not_ready";

/**
 * Reserves a refund for an effect projection. A payment that is not recorded or captured yet asks
 * for the event to be delivered again; every other refusal is final for the event as it stands.
 */
export async function reserveRefundForEffect<T>(reserve: () => Promise<T>): Promise<T> {
  try {
    return await reserve();
  } catch (error) {
    if (error instanceof PaymentsDomainError && error.code === REFUND_PAYMENT_NOT_READY) {
      throw createTransientProjectionError(error.message, { cause: error });
    }
    throw error;
  }
}
