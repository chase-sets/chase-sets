import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { processorRefundUpdate, type PaymentProcessorWebhookEvent } from "@chase-sets/payment-processing";
import { createId } from "@chase-sets/primitives/typed-ids";
import { PaymentsDomainError } from "../../../support/runtime-support/common";
import {
  paymentLockKey,
  type PaymentTransaction,
  type PaymentWebhookResult,
} from "../../payments/api/webhook-transaction";
import {
  getPaymentById,
  getPaymentProviderOperationStatus,
  getRefundEffectOperation,
  parkSubmittedRefundEffectOperation,
  recordPaymentReconciliationRun,
} from "../../payments/read-model/queries";
import type { RefundCommand, RefundEvent, RefundState } from "../domain/domain";

const refundOperationKeyPrefix = "payments:refund:";
/** The provider operation that submits a refund reserved by a refund effect. It is also the refund's first processor idempotency key. */
export const refundEffectOperationKey = (refundId: string) => `${refundOperationKeyPrefix}${refundId}`;
/** The refund that a refund effect's provider operation submits. */
export const refundIdOfEffectOperation = (operationKey: string) => operationKey.slice(refundOperationKeyPrefix.length);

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

/**
 * Parks the effect of a refund the processor accepted and then failed, whether the effect was still
 * in progress or already marked as handed to the processor.
 */
export async function parkRefundEffectFailedAtProcessor(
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
         AND status IN ('processing', 'refund-requested')`,
      [effect.orderId, effect.refundId, effect.failureMessage, effect.now],
    );
  }
}

/** Whether the processor reports a refund as one that did not reach the buyer. */
export const refundDidNotReachBuyer = (processorStatus: string) =>
  processorStatus === "failed" || processorStatus === "canceled" || processorStatus === "cancelled";

/** Why a refund the processor accepted and then failed or cancelled is parked for an operator. */
export function refundFailedAtProcessorReason(
  refund: Readonly<{ refundId: string; processorStatus: string; failureReason: string | null; issued?: boolean }>,
): string {
  const outcome = refund.processorStatus === "failed" ? "failed" : "cancelled";
  const reason = refund.failureReason ? ` (${refund.failureReason})` : "";
  const before = refund.issued
    ? "was recorded as issued and the payment processor then"
    : "was accepted by the payment processor, which then";
  return `Refund ${refund.refundId} ${before} ${outcome} it${reason}. It did not reach the buyer and needs manual review.`;
}

type RefundStream = Readonly<{
  commandHandler: CommandHandler<RefundCommand, RefundState, RefundEvent>;
  repository: Readonly<{ load: (streamId: string) => Promise<Readonly<{ state: RefundState }>> }>;
}>;

/**
 * Takes the processor's report that a refund of an order payment did not reach the buyer, inside
 * the transaction of the report. Nothing is sent, and the refund keeps its reserved amount.
 *
 * A refund not yet recorded as issued is recorded as failed. A refund already recorded as issued
 * stays as recorded, because its money movements here have been made; it is put in front of an
 * operator instead. Either way the refund's effect and provider operation are parked, and every
 * report acted on leaves a reconciliation record that asks for attention.
 *
 * A report is acted on only when it is about the processor refund this refund is known by. While a
 * submission is still under way that is not known yet, so the report is asked for again later.
 * Reports about a refund already parked, an earlier submission's processor refund, or a refund not
 * recorded here change nothing.
 */
export async function refundFailedAtProcessor(
  transaction: PaymentTransaction,
  refunds: RefundStream,
  event: PaymentProcessorWebhookEvent,
  context: EventStoreContext,
): Promise<PaymentWebhookResult> {
  const ignored = { received: true, ignored: true } as const;
  const update = processorRefundUpdate(event);
  if (!update?.refundId || (update.status !== "failed" && update.status !== "cancelled")) return ignored;
  const refundId = update.refundId;
  const streamId = `payments.refund-${refundId}`;
  const paymentId = (await refunds.repository.load(streamId)).state.paymentId;
  if (!paymentId || (update.internalPaymentId && update.internalPaymentId !== paymentId)) return ignored;

  await transaction.lock(paymentLockKey(paymentId));
  const { state: refund } = await refunds.repository.load(streamId);
  if (refund.refundId !== refundId || refund.paymentId !== paymentId || refund.processorName !== update.processorName) {
    return ignored;
  }
  const operationKey = refundEffectOperationKey(refundId);
  const operation = await getRefundEffectOperation(transaction.db, operationKey, { lock: true });
  const submission = operation?.status ?? (await getPaymentProviderOperationStatus(transaction.db, operationKey));
  if (submission === "pending") {
    throw new PaymentsDomainError(
      "Refund submission has not settled, so the processor's report is taken once it has.",
      "payment_webhook_target_not_ready",
    );
  }

  const issued = refund.status === "issued";
  if (issued) {
    if (refund.processorRefundReference !== update.processorRefundReference) return ignored;
    if (operation && operation.status !== "succeeded") return ignored;
  } else if (operation) {
    if (operation.status !== "succeeded" || operation.provider_object_reference !== update.processorRefundReference) {
      return ignored;
    }
  } else if (refund.status !== "requested") {
    return ignored;
  }

  const now = new Date().toISOString();
  const reason = refundFailedAtProcessorReason({
    refundId,
    processorStatus: update.status,
    failureReason: update.failureReason,
    issued,
  });
  if (!issued) {
    await refunds.commandHandler({
      streamId,
      command: {
        type: "RecordRefundFailure",
        processorStatus: event.processorStatus,
        failureCode: update.failureReason,
        failureMessage: reason,
        failedAt: update.occurredAt,
      },
      context,
    });
  }
  if (operation) {
    const orderId = refund.orderIds[0];
    if (orderId) {
      await parkRefundEffectFailedAtProcessor(transaction.db, { orderId, refundId, failureMessage: reason, now });
    }
    const payment = await getPaymentById(transaction.db, paymentId);
    await parkSubmittedRefundEffectOperation(transaction.db, {
      operationKey,
      targetReference: payment?.processor_payment_reference ?? update.processorPaymentReference,
      errorMessage: reason,
      parkedAt: now,
    });
  }
  await recordPaymentReconciliationRun(transaction.db, {
    reconciliationRunId: createId("rec"),
    kind: "refund-processor-failure",
    checked: 1,
    attention: 1,
    status: "attention-required",
    summary: {
      refund_id: refundId,
      payment_id: paymentId,
      processor_refund_reference: update.processorRefundReference,
      processor_status: event.processorStatus,
      failure_reason: update.failureReason,
      recorded_as: issued ? "issued" : "failed",
      parked: operation !== null,
      reason,
    },
    startedAt: now,
    completedAt: now,
  });
  return { received: true, ignored: false };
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
