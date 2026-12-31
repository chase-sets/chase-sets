import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ProviderDefinitiveRefusalError, ProviderIdempotencyConflictError } from "@chase-sets/http/provider-errors";
import { createNoopNotificationOutbox, type NotificationOutbox } from "@chase-sets/outbound-messaging";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { OrderId, PaymentId } from "@chase-sets/primitives/typed-ids";
import {
  compareMoney,
  normalizeMoneyAmount,
  normalizeRequiredText,
  PaymentsDomainError,
  subtractMoney,
  type CurrencyCode,
  type PaymentProcessorName,
  type RefundId,
} from "../../../support/runtime-support/common";
import type { PaymentProcessorGateway, ProcessorPaymentRefunds } from "@chase-sets/payment-processing";
import {
  completeRefundEffectOperation,
  deferWebhookProviderOperationRetry,
  enqueueWebhookProviderOperation,
  getPaymentById,
  getPaymentProviderOperationStatus,
  getRefundEffectOperation,
  listPaymentProviderOperationsNeedingReconciliation,
  recordPaymentProviderOperationFailed,
  recordPaymentProviderOperationSucceeded,
  recordPaymentReconciliationRun,
  reopenParkedRefundEffectOperation,
  RESERVE_BEFORE_SEND_PROTOCOL,
  type PaymentProviderOperationRow,
} from "../../payments/read-model/queries";
import { withPaymentLock, type PaymentTransactionRunner } from "../../payments/api/webhook-transaction";
import {
  buildRefundTransactionalEmailProjectionHandlers,
  PAYMENTS_REFUND_TRANSACTIONAL_EMAIL_PROJECTION,
} from "../integrations/transactional-email/transactional-email-projector";
import {
  parkRefundEffect,
  processorMachineCode,
  recordRefundEffectAtProcessor,
  recordRefundEffectAttemptFailed,
  recordRefundEffectSubmitted,
  REFUND_PAYMENT_NOT_READY,
  refundDidNotReachBuyer,
  refundEffectOperationKey,
  refundFailedAtProcessorReason,
  refundIdOfEffectOperation,
  refundSubmissionFailure,
  resumeParkedRefundEffect,
} from "../integrations/refund-effect-retry";
import { buildRefundProjectionHandlers } from "../read-model/projection";
import {
  decideRefund,
  evolveRefund,
  initialRefundState,
  type RefundCommand,
  type RefundEvent,
  type RefundState,
} from "../domain/domain";
import type { RefundCausationInput } from "../domain/causation";
import { processorRefundReason } from "../domain/processor-reason";
import {
  decidePayment,
  evolvePayment,
  amountNotReturnedByLostDisputes,
  initialPaymentState,
  PAYMENT_DISPUTE_LOST,
  remainingRefundableAmountForOrders,
  type PaymentEvent,
  type PaymentCommand,
  type PaymentState,
} from "../../payments/domain/domain";

type RefundRuntimeDeps = Readonly<{
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  processorGateway: PaymentProcessorGateway;
  notificationOutbox?: NotificationOutbox;
  runPaymentTransaction: PaymentTransactionRunner;
  /**
   * The pool the caller's transaction runs on. When that transaction can run work after it ends,
   * a reserved refund is submitted then; otherwise the reservation has already committed and the
   * refund is submitted at once.
   */
  pool?: Pick<PgTransactionalPool, "deferUntilBackendReleased" | "independentConnectionPool">;
}>;

function arraysEqual(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Distinguishes the refund outcomes so a caller (e.g. a refund effect
 * projection) can react precisely: a `requested` refund reached the processor,
 * or went wholly back to wallet balance without it, and must be marked
 * in-flight; a `reserved` refund is recorded with a fixed
 * amount and processor idempotency key but the processor has not confirmed it
 * yet, so it stays in progress and Payment reconciliation submits the same
 * request again until the outcome is known; a `parked` refund stopped being
 * submitted and waits, with its amount still reserved, for an operator to
 * resume it; a `not-refundable` refund had no remaining refundable balance on
 * the order and must be skipped rather than issued. The `amount` is the whole
 * amount reserved for the refund (possibly clamped below the requested amount to
 * the order's cumulative remaining refundable).
 */
export type IssueRefundOutcome =
  | Readonly<{ outcome: "requested"; refundId: RefundId; version: number; amount: string }>
  | Readonly<{ outcome: "reserved"; refundId: RefundId; version: number; amount: string }>
  | Readonly<{ outcome: "parked"; refundId: RefundId; version: number; amount: string; reason: string }>
  | Readonly<{ outcome: "not-refundable"; refundId: RefundId; reason: string }>;

/** Why a parked refund was left as it is. Nothing was changed and nothing was sent. */
export type ResumeParkedRefundRefusal =
  | "refund_not_found"
  | "refund_not_resumable"
  | "refund_processor_state_unknown"
  | "refund_processor_mismatch"
  | "refund_processor_unrecorded_refunds"
  | "refund_failed_after_issue";

/**
 * What resuming a parked refund did. `resumed` put the same refund, for the same amount, back in
 * line to be submitted; `at-processor` and `completed` found that the processor already holds it
 * and closed the waiting records instead; `not-parked` found nothing to resume.
 */
export type ResumeParkedRefundOutcome =
  | Readonly<{
      outcome: "resumed";
      refundId: string;
      amount: string;
      idempotencyKey: string;
      newIdempotencyKey: boolean;
    }>
  | Readonly<{ outcome: "at-processor"; refundId: string; processorRefundReference: string }>
  | Readonly<{ outcome: "completed"; refundId: string; processorRefundReference: string }>
  | Readonly<{ outcome: "not-parked"; refundId: string; status: "pending" | "succeeded" }>
  | Readonly<{ outcome: "refused"; refundId: string; code: ResumeParkedRefundRefusal; reason: string }>;

export type IssueRefundParams = Readonly<{
  refundId?: RefundId;
  paymentId: PaymentId;
  orderIds: readonly string[];
  amount: string;
  reason: string;
  causation?: RefundCausationInput | null;
  /**
   * When set, the amount is clamped to the order's authoritative cumulative
   * remaining refundable (settled + reserved) instead of being rejected when it
   * exceeds it; a zero remaining yields a `not-refundable` outcome. Leave unset
   * for callers that must refund an exact amount or fail loudly.
   */
  capToRemainingRefundable?: boolean;
}>;

export type RefundServices = Readonly<{
  commandHandler: CommandHandler<RefundCommand, RefundState, RefundEvent>;
  issueRefund: (params: IssueRefundParams, context: EventStoreContext) => Promise<IssueRefundOutcome>;
  /**
   * Whether the Payment's own record shows it captured. Its payment page shows the same a moment
   * later, so a refund effect that does not find a capture on the page asks here before it
   * concludes that the order was not paid.
   */
  paymentCaptureIsRecorded: (paymentId: string) => Promise<boolean>;
  /**
   * Puts a parked refund back in line to be submitted, for the amount it was reserved with, once
   * the payment processor confirms it does not already hold it. It sends nothing itself. The
   * operator's reason is kept with the record of what was decided.
   */
  resumeParkedRefund: (
    params: Readonly<{ refundId: string; reason: string }>,
    context: EventStoreContext,
  ) => Promise<ResumeParkedRefundOutcome>;
  projectors: readonly ProjectionHandlerSet[];
}>;

/** The reference and status a refund is recorded with when all of it goes back to wallet balance. */
const balanceCreditRefundReference = (refundId: RefundId) => `balance-credit-refund:${refundId}`;
const BALANCE_CREDIT_REFUND_STATUS = "balance-credit-refunded";

export const refundAggregate = (eventStore: EventStore) =>
  createAggregateCommandHandler({
    eventStore,
    codec: createPassthroughDomainEventCodec<RefundEvent>(),
    initialState: () => initialRefundState,
    evolve: evolveRefund,
    decide: decideRefund,
  });
const paymentAggregate = (eventStore: EventStore) =>
  createAggregateCommandHandler({
    eventStore,
    codec: createPassthroughDomainEventCodec<PaymentEvent>(),
    initialState: () => initialPaymentState,
    evolve: evolvePayment,
    decide: decidePayment,
  });
export async function prepareRefund(
  { db, eventStore }: { db: PgQueryable; eventStore: EventStore },
  params: IssueRefundParams,
  context: EventStoreContext,
  handlers?: Readonly<{
    payment: CommandHandler<PaymentCommand, PaymentState, PaymentEvent>;
    refund: CommandHandler<RefundCommand, RefundState, RefundEvent>;
  }>,
) {
  const payment = await getPaymentById(db, params.paymentId);
  // A refund can be asked for before its payment is recorded or captured here. The same request
  // succeeds once it is, so these two are told apart from a refund that can never be made.
  if (!payment) {
    throw new PaymentsDomainError("Payment not found.", REFUND_PAYMENT_NOT_READY);
  }
  if (payment.status === "provider-pending" || payment.status === "pending-confirmation") {
    throw new PaymentsDomainError("Payment is not captured yet.", REFUND_PAYMENT_NOT_READY);
  }
  // A capped refund of a fully refunded payment has nothing left to refund, which is decided below.
  const nothingLeft = payment.status === "refunded" && params.capToRemainingRefundable === true;
  const captured =
    payment.status === "captured" || payment.status === "partially-refunded" || payment.status === "disputed";
  if (!captured && !nothingLeft) {
    throw new PaymentsDomainError("Only captured payments can be refunded.");
  }
  if (payment.processor_payment_reference === null) {
    throw new PaymentsDomainError("Payment has no processor reference.");
  }
  const { commandHandler: defaultPaymentCommandHandler, repository: paymentRepository } = paymentAggregate(eventStore);
  const paymentCommandHandler = handlers?.payment ?? defaultPaymentCommandHandler;

  const refundId = params.refundId ?? (createId("rfd") as RefundId);
  const requestedAt = new Date().toISOString();
  const requestedAmount = normalizeMoneyAmount(params.amount, {
    fieldName: "Refund amount",
  });
  const orderIds = [...new Set(params.orderIds.map((orderId) => orderId.trim()).filter(Boolean))];
  if (orderIds.length === 0) {
    throw new PaymentsDomainError("Refund must reference at least one order.");
  }
  const invalidOrderId = orderIds.find((orderId) => !payment.order_ids.includes(orderId));
  if (invalidOrderId) {
    throw new PaymentsDomainError("Refund order must belong to the payment.");
  }
  const reason = normalizeRequiredText(params.reason, "Refund reason is required.");
  const currencyCode = payment.currency_code as CurrencyCode;
  const processorName = payment.processor_name as PaymentProcessorName;
  const refundStreamId = `payments.refund-${refundId}`;

  // Resolve the amount to actually request. A refund that was already
  // requested (including one that failed at the gateway and is now being
  // retried) reuses its own reserved amount verbatim so the retry is a
  // no-op reservation and the processor idempotency key dedupes it. A
  // brand-new refund with capping enabled is clamped to the order's
  // authoritative cumulative remaining refundable.
  let amount: string = requestedAmount;
  const existingRefund = params.refundId ? await refundAggregate(eventStore).repository.load(refundStreamId) : null;
  if (existingRefund && existingRefund.state.refundId !== null) {
    if (existingRefund.state.status === "issued") {
      if (
        existingRefund.state.paymentId !== params.paymentId ||
        !arraysEqual(existingRefund.state.orderIds, orderIds) ||
        existingRefund.state.currencyCode !== currencyCode ||
        existingRefund.state.reason !== reason ||
        existingRefund.state.processorName !== processorName
      ) {
        throw new PaymentsDomainError("Refund request does not match the existing refund.");
      }
      return {
        outcome: "requested",
        refundId,
        version: existingRefund.version,
        amount: existingRefund.state.amount!,
      } as const;
    }
    // Reuse the already-reserved amount for a retry of a requested/failed refund.
    amount = existingRefund.state.amount!;
  } else if (params.capToRemainingRefundable) {
    const { state: paymentState } = await paymentRepository.load(`payments.payment-${params.paymentId}`);
    const remaining = remainingRefundableAmountForOrders(paymentState, orderIds as OrderId[], refundId);
    if (compareMoney(remaining, "0.00") <= 0) {
      // A refund that has not completed keeps its amount held, also while it waits for an operator.
      // Naming it shows that the order is not refunded yet and which refund still has to finish.
      const holding = paymentState.refundRequests
        .filter((request) => request.refundId !== refundId)
        .filter((request) => request.orderIds.some((orderId) => (orderIds as readonly string[]).includes(orderId)))
        .map((request) => request.refundId);
      return {
        outcome: "not-refundable",
        refundId,
        reason:
          holding.length > 0
            ? `Order has no remaining refundable amount while refund ${holding.join(", ")} has not completed.`
            : "Order has no remaining refundable amount.",
      } as const;
    }
    if (compareMoney(amount, remaining) > 0) {
      amount = remaining;
    }
  } else {
    const remainingRefundableAmount = subtractMoney(payment.amount, payment.refunded_amount);
    if (compareMoney(amount, remainingRefundableAmount) > 0) {
      throw new PaymentsDomainError("Refund amount cannot exceed the remaining refundable payment amount.");
    }
  }

  // The Payment decides, when the request is first recorded, how much of the refund its processor
  // returns and how much goes back to the wallet balance applied at checkout.
  let split: Readonly<{ amount: string; balanceCreditRefundAmount: string }> | undefined;
  try {
    const recorded = await paymentCommandHandler({
      streamId: `payments.payment-${params.paymentId}`,
      command: {
        type: "RequestPaymentRefund",
        refundId,
        orderIds: orderIds as OrderId[],
        amount,
        requestedAt,
      },
      context,
    });
    split = recorded.state.refundRequests.find((request) => request.refundId === refundId);
  } catch (error) {
    if (error instanceof PaymentsDomainError && error.code === PAYMENT_DISPUTE_LOST) {
      const { state } = await paymentRepository.load(`payments.payment-${params.paymentId}`);
      const notReturned = amountNotReturnedByLostDisputes(state);
      const remedyId = params.causation?.remedyId ?? null;
      const isPart = compareMoney(notReturned, "0.00") > 0;
      if (isPart || remedyId !== null) {
        // The bank returned only a part, for example not what the buyer paid from wallet balance, or a
        // remedy already promised its own amount. Neither is dropped without an operator seeing it.
        await recordPaymentReconciliationRun(db, {
          reconciliationRunId: `rec_lost_dispute_${refundId.replace(/^rfd_/, "")}`,
          kind: "refund-after-lost-dispute",
          checked: 1,
          attention: 1,
          status: "attention-required",
          summary: {
            refund_id: refundId,
            payment_id: params.paymentId,
            order_ids: orderIds,
            remedy_id: remedyId,
            requested_amount: amount,
            not_returned_amount: notReturned,
            currency_code: currencyCode,
            reason: isPart
              ? "The bank returned only a part of this payment, so an operator decides what the buyer is still owed."
              : "The bank already returned this payment, so the remedy's refund was not made.",
          },
          startedAt: requestedAt,
          completedAt: requestedAt,
        });
      }
      return { outcome: "not-refundable", refundId, reason: error.message } as const;
    }
    // A concurrent refund can consume the order's remaining refundable
    // between the cap read and the reservation append. In capped mode this
    // is not a fault — the order is simply already exhausted — so surface it
    // as not-refundable (skip) rather than a failure to retry.
    if (
      params.capToRemainingRefundable &&
      error instanceof PaymentsDomainError &&
      /remaining refundable/i.test(error.message)
    ) {
      return { outcome: "not-refundable", refundId, reason: error.message } as const;
    }
    throw error;
  }
  const refundCommandHandler = handlers?.refund ?? refundAggregate(eventStore).commandHandler;
  const requested = await refundCommandHandler({
    streamId: refundStreamId,
    command: {
      type: "RequestRefund",
      refundId,
      paymentId: params.paymentId,
      orderIds: orderIds as OrderId[],
      amount,
      currencyCode,
      reason,
      processorName,
      causation: params.causation ?? null,
      requestedAt,
    },
    context,
  });
  if (split && compareMoney(processorRefundPart(split), "0.00") === 0) {
    // The processor has nothing to return for this refund, so it is complete as soon as it is
    // recorded and the processor is never asked. Both facts are appended in the caller's
    // transaction; Settlement returns the wallet balance from the Payment's refund fact.
    const completed = {
      processorRefundReference: balanceCreditRefundReference(refundId),
      processorStatus: BALANCE_CREDIT_REFUND_STATUS,
      balanceCreditRefundAmount: split.balanceCreditRefundAmount,
    };
    const issued = await refundCommandHandler({
      streamId: refundStreamId,
      command: { type: "RecordRefundIssued", ...completed, issuedAt: requestedAt },
      context,
    });
    await paymentCommandHandler({
      streamId: `payments.payment-${params.paymentId}`,
      command: {
        type: "RecordPaymentRefund",
        ...completed,
        refundId,
        orderIds: orderIds as OrderId[],
        amount,
        refundedAt: requestedAt,
      },
      context,
    });
    return { outcome: "requested", refundId, version: issued.version, amount } as const;
  }
  return {
    outcome: "prepared",
    refundId,
    refundStreamId,
    orderIds,
    amount,
    currencyCode,
    reason,
    processorName,
    processorPaymentReference: payment.processor_payment_reference,
    buyerAccountId: payment.buyer_account_id,
    version: requested.version,
    newRequest: requested.newEvents.length > 0,
    refundStatus: requested.state.status,
  } as const;
}

export { refundEffectOperationKey };

/** The processor's share of a refund: its amount less the part that goes back to wallet balance. */
const processorRefundPart = (refund: Readonly<{ amount: string; balanceCreditRefundAmount: string }>) =>
  subtractMoney(refund.amount, refund.balanceCreditRefundAmount);

/**
 * What the processor returns for a recorded refund. Every submission of the refund, first or
 * repeated, sends this same amount, and the processor's own record of the refund shows it.
 */
export async function requestedRefundProcessorAmount(
  eventStore: EventStore,
  refund: Readonly<{ paymentId: PaymentId; refundId: string; amount: string }>,
) {
  const { state } = await paymentAggregate(eventStore).repository.load(`payments.payment-${refund.paymentId}`);
  const recorded =
    state.refundRequests.find((entry) => entry.refundId === refund.refundId) ??
    state.issuedRefunds.find((entry) => entry.refundId === refund.refundId);
  return recorded ? processorRefundPart(recorded) : refund.amount;
}

// A processor keeps an idempotency key for at least a day. Past that an unanswered request can
// no longer be repeated safely, because the same key could create a second refund.
const REFUND_RESUBMISSION_WINDOW_MS = 23 * 60 * 60 * 1000;

const resumedKeyMarker = ":resumed:";
/** When the processor idempotency key in use was first recorded: at reservation, or when an operator resumed the refund under a new one. */
function idempotencyKeyRecordedAt(operation: PaymentProviderOperationRow): number {
  const marker = operation.idempotency_key.lastIndexOf(resumedKeyMarker);
  const resumedAt =
    operation.idempotency_key.startsWith(operation.operation_key) && marker === operation.operation_key.length
      ? Number(operation.idempotency_key.slice(marker + resumedKeyMarker.length))
      : Number.NaN;
  return Number.isFinite(resumedAt) ? resumedAt : new Date(operation.created_at).getTime();
}

/** Why a refund is parked when the processor holds its idempotency key for a request with other contents. */
const keyConflictParkReason = (refundId: string) =>
  `Refund ${refundId} could not be submitted because the payment processor holds its request key for a different request. It needs manual review.`;

/**
 * Whether every refund the processor holds on a payment is recorded here: as an issued refund known
 * by the same processor reference, or as a refund request, issued or still open, that carries the
 * same refund id. Each record answers for one processor refund of its own processor part, so a refund
 * made some other way is never taken for one of ours.
 */
function everyProcessorRefundIsRecorded(
  held: ProcessorPaymentRefunds["refunds"],
  payment: PaymentState,
  resumedRefundId: string,
): boolean {
  const issued = [...payment.issuedRefunds];
  const open = payment.refundRequests.filter((request) => request.refundId !== resumedRefundId);
  const take = <T extends Readonly<{ amount: string; balanceCreditRefundAmount: string }>>(
    records: T[],
    amount: string,
    matches: (record: T) => boolean,
  ) => {
    const index = records.findIndex(
      (record) => matches(record) && compareMoney(processorRefundPart(record), amount) === 0,
    );
    if (index >= 0) records.splice(index, 1);
    return index >= 0;
  };
  // References are matched first, so a refund id never claims the record another processor refund is known by.
  const withoutReference = held.filter(
    (refund) =>
      !take(issued, refund.amount, (record) => record.processorRefundReference === refund.processorRefundReference),
  );
  return withoutReference.every(
    ({ refundId, amount }) =>
      refundId !== null &&
      (take(issued, amount, (record) => record.processorRefundReference === null && record.refundId === refundId) ||
        take(open, amount, (record) => record.refundId === refundId)),
  );
}

type RefundSubmissionDeps = Readonly<{
  db: PgQueryable;
  eventStore: EventStore;
  processorGateway: PaymentProcessorGateway;
}>;

/**
 * Submits a refund that a refund effect reserved, using the amount fixed when it was reserved and
 * the processor idempotency key recorded for it, so repeating it can never create a second or a
 * different refund.
 *
 * Returns null once the processor has the refund. Throws while the outcome is still unknown, or
 * the processor could not take the request for a reason that is not about this refund: the
 * operation stays pending and its next submission is put off, a little longer each time. Returns
 * the reason when the refund is parked for an operator instead: the processor refused this refund
 * for good, or made it and failed it in the same answer, both of which also record the refund as
 * failed; or the request is too old to repeat safely, or the processor holds its key for a request
 * with other contents, both of which record nothing because the outcome is not known.
 */
export async function submitRefundEffectOperation(
  deps: RefundSubmissionDeps,
  operation: PaymentProviderOperationRow,
  context: EventStoreContext,
): Promise<string | null> {
  const refundId = refundIdOfEffectOperation(operation.operation_key);
  const streamId = `payments.refund-${refundId}`;
  const { commandHandler, repository } = refundAggregate(deps.eventStore);
  const { state } = await repository.load(streamId);
  const target = operation.provider_object_reference;
  const orderId = state.orderIds[0];
  if (
    state.refundId !== refundId ||
    state.paymentId === null ||
    state.paymentId !== operation.payment_id ||
    !state.amount ||
    !state.currencyCode ||
    !state.reason ||
    !orderId ||
    !target
  ) {
    throw new Error("Refund operation does not match its reserved refund.");
  }
  const effect = { orderId, refundId };
  const park = async (reason: string) => {
    await parkRefundEffect(deps.db, { ...effect, failureMessage: reason, now: new Date().toISOString() });
    await recordPaymentProviderOperationFailed(deps.db, {
      operationKey: operation.operation_key,
      errorMessage: reason,
    });
    return reason;
  };
  const refused = (recorded: string | null) =>
    `Refund ${refundId} was refused by the payment processor and needs manual review: ${recorded ?? "no reason was recorded."}`;

  if (state.status === "issued") {
    await recordRefundEffectSubmitted(deps.db, { ...effect, amount: state.amount, now: new Date().toISOString() });
    await recordPaymentProviderOperationSucceeded(deps.db, {
      operationKey: operation.operation_key,
      providerObjectReference: state.processorRefundReference ?? target,
    });
    return null;
  }
  // A refused refund is submitted again only under the key an operator resumed it with.
  if (state.status === "failed" && operation.idempotency_key === operation.operation_key) {
    return park(refused(state.failureMessage));
  }
  if (!(Date.now() - idempotencyKeyRecordedAt(operation) < REFUND_RESUBMISSION_WINDOW_MS)) {
    return park(`Refund ${refundId} is unresolved beyond the safe processor retry window and needs manual review.`);
  }

  const processorAmount = await requestedRefundProcessorAmount(deps.eventStore, {
    paymentId: state.paymentId,
    refundId,
    amount: state.amount,
  });
  let created: Awaited<ReturnType<PaymentProcessorGateway["createRefund"]>>;
  try {
    created = await deps.processorGateway.createRefund({
      refundId: state.refundId,
      paymentId: state.paymentId,
      orderIds: state.orderIds,
      processorPaymentReference: target,
      amount: processorAmount,
      currencyCode: state.currencyCode,
      reason: processorRefundReason(state.reason),
      idempotencyKey: operation.idempotency_key,
    });
  } catch (error) {
    // Only our own reason is kept, with the processor's machine-readable code; its wording is not.
    const { message: failureMessage, processorCode } = refundSubmissionFailure(error);
    const failedAt = new Date().toISOString();
    await recordRefundEffectAttemptFailed(deps.db, { ...effect, failureMessage, now: failedAt });
    // Repeating a request under a key the processor holds for other contents can never succeed, and
    // the answer does not say what the first request did. It waits for an operator, who resumes it
    // under a new key once the processor confirms it holds no refund for this request.
    if (error instanceof ProviderIdempotencyConflictError) {
      return park(keyConflictParkReason(refundId));
    }
    // Only the processor refusing this refund for good is a known outcome. After any other
    // failure the refund may still go through, or may already have, so it stays requested and is
    // submitted again later; the processor's own report can still complete it in the meantime.
    if (!(error instanceof ProviderDefinitiveRefusalError)) {
      await deferWebhookProviderOperationRetry(deps.db, {
        operationKey: operation.operation_key,
        errorMessage: failureMessage,
      });
      throw error;
    }
    await commandHandler({
      streamId,
      command: {
        type: "RecordRefundFailure",
        processorStatus: "failed",
        failureCode: processorCode,
        failureMessage,
        failedAt,
      },
      context,
    });
    return park(refused(failureMessage));
  }

  // The processor made the refund and failed or cancelled it in the same answer, so it did not
  // reach the buyer. It is not sent again until an operator resumes it.
  if (refundDidNotReachBuyer(created.processorStatus)) {
    const reason = refundFailedAtProcessorReason({
      refundId,
      processorStatus: created.processorStatus,
      failureReason: created.failureReason ?? null,
    });
    await commandHandler({
      streamId,
      command: {
        type: "RecordRefundFailure",
        processorStatus: created.processorStatus,
        failureCode: processorMachineCode(created.failureReason),
        failureMessage: reason,
        failedAt: new Date().toISOString(),
      },
      context,
    });
    return park(reason);
  }

  await recordRefundEffectSubmitted(deps.db, { ...effect, amount: state.amount, now: new Date().toISOString() });
  await recordPaymentProviderOperationSucceeded(deps.db, {
    operationKey: operation.operation_key,
    providerObjectReference: created.processorRefundReference,
  });
  return null;
}

const resumeRefusals: Readonly<Record<ResumeParkedRefundRefusal, string>> = {
  refund_not_found: "No refund is recorded for this refund id.",
  refund_not_resumable:
    "This refund is recorded, but it has no parked submission to put back in line. Nothing was changed; escalate to the Payments owner.",
  refund_processor_state_unknown:
    "The payment processor could not confirm what it holds for this payment. Nothing was changed; try again later.",
  refund_processor_mismatch:
    "The payment processor holds a refund for this request that does not match what is recorded here. Nothing was changed; escalate to the Payments owner.",
  refund_processor_unrecorded_refunds:
    "The payment processor holds a refund on this payment that is not recorded here. Nothing was changed; escalate to the Payments owner.",
  refund_failed_after_issue:
    "This refund was recorded as issued and the payment processor no longer holds it. Nothing was changed; escalate to the Payments owner.",
};

/** The longest reason an operator may give for resuming a refund. */
export const RESUME_REASON_MAX_LENGTH = 500;

export function createRefundRuntime(deps: RefundRuntimeDeps): RefundServices {
  const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();
  const refundCommandHandler = refundAggregate(deps.eventStore).commandHandler;

  return {
    commandHandler: refundCommandHandler,
    async paymentCaptureIsRecorded(paymentId) {
      const { state } = await paymentAggregate(deps.eventStore).repository.load(`payments.payment-${paymentId}`);
      return state.capturedAt !== null;
    },
    async issueRefund(params, context) {
      // The reservation is the refund request, the Payment's hold on the amount and the provider
      // operation that will submit it. They commit together with the caller's transaction, before
      // the processor is called, so a failed or unanswered submission never loses them.
      const reserved = await withPaymentLock(deps.runPaymentTransaction, params.paymentId, async (transaction) => {
        const prepared = await prepareRefund(transaction, params, context);
        if (prepared.outcome !== "prepared") return prepared;
        const operationKey = refundEffectOperationKey(prepared.refundId);
        if (prepared.newRequest) {
          await enqueueWebhookProviderOperation(transaction.db, {
            key: operationKey,
            kind: "refund-effect",
            providerName: prepared.processorName,
            accountId: prepared.buyerAccountId,
            paymentId: params.paymentId,
            targetReference: prepared.processorPaymentReference,
            creationProtocol: RESERVE_BEFORE_SEND_PROTOCOL,
          });
        }
        const operationStatus = prepared.newRequest
          ? "pending"
          : await getPaymentProviderOperationStatus(transaction.db, operationKey);
        return { ...prepared, operationKey, operationStatus };
      });
      if (reserved.outcome !== "prepared") return reserved;
      const { refundId, version, amount, operationKey, operationStatus } = reserved;

      const atProcessor = { outcome: "requested", refundId, version, amount } as const;
      // A parked refund keeps its reservation and is submitted again only once an operator resumes
      // it, which puts its operation back to pending.
      if (operationStatus === "failed") {
        return {
          outcome: "parked",
          refundId,
          version,
          amount,
          reason: `Refund ${refundId} is parked until an operator resumes it.`,
        };
      }
      // A refund that failed before submissions were recorded has none to resume or to send again.
      if (operationStatus === null && reserved.refundStatus === "failed") {
        return {
          outcome: "parked",
          refundId,
          version,
          amount,
          reason: `Refund ${refundId} failed and has no recorded submission to resume. It needs manual review.`,
        };
      }
      // A request with no pending submission was already handed to the processor.
      if (operationStatus !== "pending") return atProcessor;

      // Only a committed reservation may be submitted, so the claim reads through a connection of its
      // own when the caller's transaction could still be open on this one.
      const committed = deps.pool?.independentConnectionPool ?? deps.db;
      const submit = async () => {
        try {
          const [operation] = await listPaymentProviderOperationsNeedingReconciliation(committed, {
            limit: 1,
            claimOwnerId: createId("claim"),
            webhookOperationKey: operationKey,
          });
          return operation ? (await submitRefundEffectOperation(deps, operation, context)) === null : false;
        } catch {
          // The committed operation stays pending. Payment reconciliation submits it again once this claim expires.
          return false;
        }
      };
      const deferred = deps.pool?.deferUntilBackendReleased?.(operationKey, async (retrying) => {
        // A retry follows a rollback, so nothing is committed yet for this pass to submit.
        if (!retrying) await submit();
      });
      if (deferred || !(await submit())) return { outcome: "reserved", refundId, version, amount };
      return atProcessor;
    },
    async resumeParkedRefund(params, context) {
      const refundId = params.refundId.trim();
      const operatorReason = normalizeRequiredText(params.reason, "A reason is required to resume a refund.");
      if (operatorReason.length > RESUME_REASON_MAX_LENGTH) {
        throw new PaymentsDomainError(`A reason to resume a refund is at most ${RESUME_REASON_MAX_LENGTH} characters.`);
      }
      const startedAt = new Date().toISOString();
      const operationKey = refundEffectOperationKey(refundId);
      const streamId = `payments.refund-${refundId}`;
      const refuse = (code: ResumeParkedRefundRefusal) =>
        ({ outcome: "refused", refundId, code, reason: resumeRefusals[code] }) as const;
      // What was decided, by whom and why. It is written with the decision, in the same transaction.
      const record = async (db: PgQueryable, paymentId: string | null, decision: ResumeParkedRefundOutcome) => {
        const refusedResume = decision.outcome === "refused";
        await recordPaymentReconciliationRun(db, {
          reconciliationRunId: createId("rec"),
          kind: "refund-resume",
          checked: 1,
          attention: refusedResume ? 1 : 0,
          status: refusedResume ? "attention-required" : "completed",
          summary: {
            refund_id: refundId,
            payment_id: paymentId,
            outcome: decision.outcome,
            code: refusedResume ? decision.code : null,
            reason: refusedResume ? decision.reason : null,
            operator_user_id: context.audit.performedByUserId,
            operator_reason: operatorReason,
            idempotency_key: decision.outcome === "resumed" ? decision.idempotencyKey : null,
            processor_refund_reference:
              decision.outcome === "at-processor" || decision.outcome === "completed"
                ? decision.processorRefundReference
                : null,
          },
          startedAt,
          completedAt: new Date().toISOString(),
        });
        return decision;
      };

      const { state: reservedRefund } = await refundAggregate(deps.eventStore).repository.load(streamId);
      if (reservedRefund.refundId !== refundId) return refuse("refund_not_found");
      const paymentId = reservedRefund.paymentId;
      const parked = await getRefundEffectOperation(deps.db, operationKey);
      const target = parked?.provider_object_reference;
      // A refund recorded without a submission of its own cannot be put back in line.
      if (!parked || paymentId === null || paymentId !== parked.payment_id || !target) {
        return record(deps.db, paymentId, refuse("refund_not_resumable"));
      }
      if (parked.status !== "failed") return { outcome: "not-parked", refundId, status: parked.status };

      // Ask the processor before taking the payment's lock. A failed or unsettled answer changes nothing.
      let atProcessor: ProcessorPaymentRefunds | null = null;
      try {
        atProcessor =
          (await deps.processorGateway.retrievePaymentRefunds?.({
            refundId,
            paymentId,
            processorPaymentReference: target,
          })) ?? null;
      } catch {
        atProcessor = null;
      }

      return withPaymentLock(deps.runPaymentTransaction, paymentId, async (transaction) => {
        const decide = async (): Promise<ResumeParkedRefundOutcome> => {
          const operation = await getRefundEffectOperation(transaction.db, operationKey, { lock: true });
          if (!operation) return refuse("refund_not_resumable");
          if (operation.status !== "failed") return { outcome: "not-parked", refundId, status: operation.status };
          const { state: refund } = await refundAggregate(transaction.eventStore).repository.load(streamId);
          const orderId = refund.orderIds[0];
          const amount = refund.amount;
          if (refund.refundId !== refundId || refund.paymentId !== paymentId || !amount || !orderId) {
            return refuse("refund_not_resumable");
          }
          const now = new Date().toISOString();
          const effect = { orderId, refundId };
          const closeAtProcessor = async (processorRefundReference: string) => {
            await recordRefundEffectAtProcessor(transaction.db, { ...effect, amount, now });
            await completeRefundEffectOperation(transaction.db, {
              operationKey,
              providerObjectReference: processorRefundReference,
              completedAt: now,
            });
            return processorRefundReference;
          };

          // A refund is made in the currency of its payment, so an answer with another currency, or
          // with none that can be read, does not say what the processor holds.
          if (!atProcessor || atProcessor.refunds.some((entry) => entry.currencyCode !== refund.currencyCode)) {
            return refuse("refund_processor_state_unknown");
          }
          if (refund.status === "issued") {
            // A refund recorded as issued is closed only while the processor still holds it.
            const issuedAs = refund.processorRefundReference;
            if (!issuedAs || !atProcessor.refunds.some((entry) => entry.processorRefundReference === issuedAs)) {
              return refuse("refund_failed_after_issue");
            }
            return { outcome: "completed", refundId, processorRefundReference: await closeAtProcessor(issuedAs) };
          }
          const [held, ...others] = atProcessor.refunds.filter((entry) => entry.refundId === refundId);
          if (held) {
            // One request is held at most once, for the processor's part of its recorded amount. A
            // refund recorded as refused can be held only if it was sent again since, under the key an
            // operator resumed it with.
            const refusedAsHeld = refund.status === "failed" && operation.idempotency_key === operation.operation_key;
            const processorAmount = await requestedRefundProcessorAmount(transaction.eventStore, {
              paymentId,
              refundId,
              amount,
            });
            if (others.length > 0 || refusedAsHeld || compareMoney(held.amount, processorAmount) !== 0) {
              return refuse("refund_processor_mismatch");
            }
            return {
              outcome: "at-processor",
              refundId,
              processorRefundReference: await closeAtProcessor(held.processorRefundReference),
            };
          }
          // The processor holds no refund for this request. Every refund it does hold on the payment
          // must be one recorded here before this one is sent. Totals are not enough: a refund made
          // some other way can stand in for a recorded one of the same amount.
          const { state: payment } = await paymentAggregate(transaction.eventStore).repository.load(
            `payments.payment-${paymentId}`,
          );
          if (!everyProcessorRefundIsRecorded(atProcessor.refunds, payment, refundId)) {
            return refuse("refund_processor_unrecorded_refunds");
          }

          // The same key is kept only while repeating the first request is still safe and the
          // processor has neither refused it for good nor refused the key itself. Otherwise the
          // confirmed absence of a refund makes a new recorded key safe. The amount never changes.
          const sameKey =
            refund.status === "requested" &&
            operation.error_message !== keyConflictParkReason(refundId) &&
            Date.now() - idempotencyKeyRecordedAt(operation) < REFUND_RESUBMISSION_WINDOW_MS;
          const idempotencyKey = sameKey
            ? operation.idempotency_key
            : `${operationKey}${resumedKeyMarker}${Date.now()}`;
          const reopened = await reopenParkedRefundEffectOperation(transaction.db, {
            operationKey,
            idempotencyKey,
            reopenedAt: now,
          });
          if (!reopened) return { outcome: "not-parked", refundId, status: "pending" };
          await resumeParkedRefundEffect(transaction.db, { ...effect, now });
          return { outcome: "resumed", refundId, amount, idempotencyKey, newIdempotencyKey: !sameKey };
        };

        const decision = await decide();
        return decision.outcome === "not-parked" ? decision : record(transaction.db, paymentId, decision);
      });
    },
    projectors: [
      createProjectionHandlerSet({
        projectionName: "payments-refund-projection",
        handlers: buildRefundProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: PAYMENTS_REFUND_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildRefundTransactionalEmailProjectionHandlers(
          deps.db,
          notificationOutbox,
          PAYMENTS_REFUND_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
      }),
    ],
  };
}
