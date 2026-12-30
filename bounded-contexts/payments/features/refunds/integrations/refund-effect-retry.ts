import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  ProviderAdapterError,
  ProviderIdempotencyConflictError,
  ProviderTimeoutError,
} from "@chase-sets/http/provider-errors";
import { processorRefundUpdate, type PaymentProcessorWebhookEvent } from "@chase-sets/payment-processing";
import { createId } from "@chase-sets/primitives/typed-ids";
import { PaymentsDomainError } from "../../../support/runtime-support/common";
import {
  paymentLockKey,
  type PaymentTransaction,
  type PaymentWebhookResult,
} from "../../payments/api/webhook-transaction";
import {
  getCapturedPaymentByOrderId,
  getPaymentById,
  getPaymentProviderOperationStatus,
  getRefundEffectOperation,
  listPaymentsOfOrderNotCapturedOnPaymentPage,
  parkSubmittedRefundEffectOperation,
  recordPaymentReconciliationRun,
  type PaymentDetailRow,
} from "../../payments/read-model/queries";
import { PAYMENT_DISPUTE_OPEN } from "../../payments/domain/domain";
import type { RefundCommand, RefundEvent, RefundState } from "../domain/domain";
import { REFUND_EFFECT_AWAITS_DISPUTE, RefundEffectSourceWait } from "./refund-effect-waits";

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

/**
 * The processor's own machine-readable code, when what it gave is one. Anything else it says is
 * free text, which is never recorded: it can name things that do not belong in our records.
 */
export const processorMachineCode = (value: string | null | undefined): string | null =>
  value && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : null;

const refundSubmissionFailures = {
  "processor-refused": "The payment processor refused this refund",
  "processor-key-conflict": "The payment processor holds the request key for a different request",
  "processor-no-answer": "The payment processor did not answer in time",
  "processor-unavailable": "The payment processor could not take the request",
  "processor-access": "The payment processor did not accept our access to it",
  "processor-balance": "The balance at the payment processor could not cover the refund",
  "processor-rejected": "The payment processor rejected the request",
  "request-failed": "The request to the payment processor did not complete",
} as const;

/** Why a refund submission did not complete, in the closed set of reasons recorded here. */
export type RefundSubmissionFailureCode = keyof typeof refundSubmissionFailures;

function refundSubmissionFailureCode(error: unknown): RefundSubmissionFailureCode {
  if (!(error instanceof ProviderAdapterError)) return "request-failed";
  if (error instanceof ProviderIdempotencyConflictError) return "processor-key-conflict";
  if (error.definiteRefusal) return "processor-refused";
  if (error instanceof ProviderTimeoutError) return "processor-no-answer";
  if (error.category === "authentication") return "processor-access";
  if (error.category === "balance_insufficient") return "processor-balance";
  if (error.category === "provider_unavailable") return "processor-unavailable";
  return "processor-rejected";
}

/**
 * What is recorded about a refund submission that did not complete: one of our own reasons, with
 * the processor's machine-readable code when it gave one. The processor's wording is left out.
 */
export function refundSubmissionFailure(
  error: unknown,
): Readonly<{ code: RefundSubmissionFailureCode; processorCode: string | null; message: string }> {
  const code = refundSubmissionFailureCode(error);
  const processorCode = error instanceof ProviderAdapterError ? processorMachineCode(error.providerCode) : null;
  const detail = processorCode ? `${code}, processor code ${processorCode}` : code;
  return { code, processorCode, message: `${refundSubmissionFailures[code]} (${detail}).` };
}

/** Why a refund the processor accepted and then failed or cancelled is parked for an operator. */
export function refundFailedAtProcessorReason(
  refund: Readonly<{ refundId: string; processorStatus: string; failureReason: string | null; issued?: boolean }>,
): string {
  const outcome = refund.processorStatus === "failed" ? "failed" : "cancelled";
  const failureReason = processorMachineCode(refund.failureReason);
  const reason = failureReason ? ` (${failureReason})` : "";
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
        failureCode: processorMachineCode(update.failureReason),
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
      failure_reason: processorMachineCode(update.failureReason),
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

const PAYMENT_PAGE_PROJECTION = "payments-payment-projection";
const ORDER_INPUT_PROJECTION = "payments-order-input-projection";

/**
 * Puts the decision off because what it needs to read has not been written yet. The projections
 * that write it run on their own, so the same event is decided once they have.
 */
function awaitRefundEffectRead(message: string, cause?: unknown): never {
  throw new RefundEffectSourceWait(message, cause === undefined ? undefined : { cause });
}

/** Puts the decision off until the bank has decided the dispute of its payment, which can take months. */
function awaitDisputeOutcome(cause: PaymentsDomainError): never {
  throw new RefundEffectSourceWait(cause.message, { cause }, REFUND_EFFECT_AWAITS_DISPUTE);
}

/**
 * Lets one refund effect at a time decide on each of these orders, until its event is committed. An
 * order's cancellation and the capture of its payment are delivered separately and each decides
 * from what the other has recorded, so they take turns: whichever comes second sees the first.
 */
export async function decideOrderRefundEffectsInTurn(db: PgQueryable, orderIds: readonly string[]): Promise<void> {
  for (const orderId of [...new Set(orderIds)].sort()) {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `payments:order-refund-effect:${orderId}`,
    ]);
  }
}

/** Puts the decision off until Payments has read the order it is about. */
export function awaitOrderInputForRefundEffect(orderId: string, awaiting: string): never {
  return awaitRefundEffectRead(`${ORDER_INPUT_PROJECTION} has not applied ${awaiting} of order ${orderId} yet.`);
}

/** What a refund effect asks of the Payment records themselves, which no projection has to catch up with. */
export type RecordedPaymentCaptures = Readonly<{
  paymentCaptureIsRecorded: (paymentId: string) => Promise<boolean>;
}>;

/**
 * The captured payment of an order, as a refund effect may act on it. The payment page follows the
 * Payment's own events, a moment behind in normal running and further while it is rebuilt. A capture
 * that is recorded and not on the page yet puts the decision off, so a refund effect is told there
 * is no captured payment only when none is recorded. A payment captured after that answer is
 * refunded when its capture is delivered.
 */
export async function readCapturedPaymentForRefundEffect(
  db: PgQueryable,
  payments: RecordedPaymentCaptures,
  order: Readonly<{ orderId: string; buyerAccountId: string | null }>,
): Promise<PaymentDetailRow | null> {
  const payment = await getCapturedPaymentByOrderId(db, order.orderId);
  if (payment) return payment;
  for (const paymentId of await listPaymentsOfOrderNotCapturedOnPaymentPage(db, order)) {
    if (await payments.paymentCaptureIsRecorded(paymentId)) {
      awaitRefundEffectRead(`${PAYMENT_PAGE_PROJECTION} has not applied the capture of payment ${paymentId} yet.`);
    }
  }
  // The page may have caught up between the reads above; this one is taken after them.
  return getCapturedPaymentByOrderId(db, order.orderId);
}

/**
 * Reserves a refund for an effect projection. A payment that is not recorded or captured yet, or whose
 * dispute is not decided, puts the decision off; every other refusal is final for the event as it stands.
 */
export async function reserveRefundForEffect<T>(reserve: () => Promise<T>): Promise<T> {
  try {
    return await reserve();
  } catch (error) {
    if (error instanceof PaymentsDomainError && error.code === REFUND_PAYMENT_NOT_READY) {
      awaitRefundEffectRead(`${PAYMENT_PAGE_PROJECTION} has not caught up with this refund: ${error.message}`, error);
    }
    if (error instanceof PaymentsDomainError && error.code === PAYMENT_DISPUTE_OPEN) awaitDisputeOutcome(error);
    throw error;
  }
}
