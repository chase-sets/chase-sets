import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ProviderDefinitiveRefusalError } from "@chase-sets/http/provider-errors";
import { createNoopNotificationOutbox, type NotificationOutbox } from "@chase-sets/outbound-messaging";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { OrderId, PaymentId } from "@chase-sets/primitives/typed-ids";
import {
  addMoney,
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
  recordRefundEffectAtProcessor,
  recordRefundEffectAttemptFailed,
  recordRefundEffectSubmitted,
  REFUND_PAYMENT_NOT_READY,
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
import {
  decidePayment,
  evolvePayment,
  initialPaymentState,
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
 * projection) can react precisely: a `requested` refund reached the processor
 * and must be marked in-flight; a `reserved` refund is recorded with a fixed
 * amount and processor idempotency key but the processor has not confirmed it
 * yet, so it stays in progress and Payment reconciliation submits the same
 * request again until the outcome is known; a `parked` refund stopped being
 * submitted and waits, with its amount still reserved, for an operator to
 * resume it; a `not-refundable` refund had no remaining refundable balance on
 * the order and must be skipped rather than issued. The `amount` is the amount
 * reserved for the processor (possibly clamped below the requested amount to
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
  | "refund_processor_state_unknown"
  | "refund_processor_mismatch"
  | "refund_processor_unrecorded_refunds";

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
   * Puts a parked refund back in line to be submitted, for the amount it was reserved with, once
   * the payment processor confirms it does not already hold it. It sends nothing itself.
   */
  resumeParkedRefund: (refundId: string, context: EventStoreContext) => Promise<ResumeParkedRefundOutcome>;
  projectors: readonly ProjectionHandlerSet[];
}>;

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
  if (payment.status !== "captured" && payment.status !== "partially-refunded" && !nothingLeft) {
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
      return {
        outcome: "not-refundable",
        refundId,
        reason: "Order has no remaining refundable amount.",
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

  try {
    await paymentCommandHandler({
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
  } catch (error) {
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

const refundOperationKeyPrefix = "payments:refund:";
/** The provider operation that submits a refund reserved by a refund effect. It is also the refund's first processor idempotency key. */
export const refundEffectOperationKey = (refundId: string) => `${refundOperationKeyPrefix}${refundId}`;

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
 * for good, which also records the refund as failed, or the request is too old to repeat safely,
 * which records nothing because the outcome is not known.
 */
export async function submitRefundEffectOperation(
  deps: RefundSubmissionDeps,
  operation: PaymentProviderOperationRow,
  context: EventStoreContext,
): Promise<string | null> {
  const refundId = operation.operation_key.slice(refundOperationKeyPrefix.length);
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
  const refused = (message: string | null) =>
    `Refund ${refundId} was refused by the payment processor and needs manual review: ${message ?? "no reason was given"}`;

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

  let created: Awaited<ReturnType<PaymentProcessorGateway["createRefund"]>>;
  try {
    created = await deps.processorGateway.createRefund({
      refundId: state.refundId,
      paymentId: state.paymentId,
      orderIds: state.orderIds,
      processorPaymentReference: target,
      amount: state.amount,
      currencyCode: state.currencyCode,
      reason: state.reason,
      idempotencyKey: operation.idempotency_key,
    });
  } catch (error) {
    const failureMessage = error instanceof Error ? error.message : "Refund failed.";
    const failedAt = new Date().toISOString();
    await recordRefundEffectAttemptFailed(deps.db, { ...effect, failureMessage, now: failedAt });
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
        failureCode: error.providerCode ?? null,
        failureMessage,
        failedAt,
      },
      context,
    });
    return park(refused(failureMessage));
  }

  await recordRefundEffectSubmitted(deps.db, { ...effect, amount: state.amount, now: new Date().toISOString() });
  await recordPaymentProviderOperationSucceeded(deps.db, {
    operationKey: operation.operation_key,
    providerObjectReference: created.processorRefundReference,
  });
  return null;
}

const resumeRefusals: Readonly<Record<ResumeParkedRefundRefusal, string>> = {
  refund_not_found: "No parked refund is recorded for this refund id.",
  refund_processor_state_unknown:
    "The payment processor could not confirm what it holds for this payment. Nothing was changed; try again later.",
  refund_processor_mismatch:
    "The payment processor holds a refund for this request that does not match what is recorded here. Nothing was changed; escalate to the Payments owner.",
  refund_processor_unrecorded_refunds:
    "The payment processor has refunded more on this payment than is recorded here. Nothing was changed; escalate to the Payments owner.",
};

export function createRefundRuntime(deps: RefundRuntimeDeps): RefundServices {
  const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();
  const refundCommandHandler = refundAggregate(deps.eventStore).commandHandler;

  return {
    commandHandler: refundCommandHandler,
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
      if (operationStatus === "failed" || (operationStatus === null && reserved.refundStatus === "failed")) {
        return {
          outcome: "parked",
          refundId,
          version,
          amount,
          reason: `Refund ${refundId} is parked until an operator resumes it.`,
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
    async resumeParkedRefund(requestedRefundId, context) {
      const refundId = requestedRefundId.trim();
      const startedAt = new Date().toISOString();
      const operationKey = refundEffectOperationKey(refundId);
      const streamId = `payments.refund-${refundId}`;
      const refuse = (code: ResumeParkedRefundRefusal) =>
        ({ outcome: "refused", refundId, code, reason: resumeRefusals[code] }) as const;

      const parked = await getRefundEffectOperation(deps.db, operationKey);
      if (!parked) return refuse("refund_not_found");
      if (parked.status !== "failed") return { outcome: "not-parked", refundId, status: parked.status };
      const { state: reservedRefund } = await refundAggregate(deps.eventStore).repository.load(streamId);
      const paymentId = reservedRefund.paymentId;
      const target = parked.provider_object_reference;
      if (reservedRefund.refundId !== refundId || paymentId === null || paymentId !== parked.payment_id || !target) {
        return refuse("refund_not_found");
      }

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

      const decision = await withPaymentLock(
        deps.runPaymentTransaction,
        paymentId,
        async (transaction): Promise<ResumeParkedRefundOutcome> => {
          const operation = await getRefundEffectOperation(transaction.db, operationKey, { lock: true });
          if (!operation) return refuse("refund_not_found");
          if (operation.status !== "failed") return { outcome: "not-parked", refundId, status: operation.status };
          const { state: refund } = await refundAggregate(transaction.eventStore).repository.load(streamId);
          const orderId = refund.orderIds[0];
          const amount = refund.amount;
          if (refund.refundId !== refundId || refund.paymentId !== paymentId || !amount || !orderId) {
            return refuse("refund_not_found");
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

          if (refund.status === "issued") {
            return {
              outcome: "completed",
              refundId,
              processorRefundReference: await closeAtProcessor(refund.processorRefundReference ?? target),
            };
          }
          if (!atProcessor) return refuse("refund_processor_state_unknown");
          const [held, ...others] = atProcessor.refunds;
          if (held) {
            // One request is held at most once, for its recorded amount. A refund recorded as refused
            // can be held only if it was sent again since, under the key an operator resumed it with.
            const refusedAsHeld = refund.status === "failed" && operation.idempotency_key === operation.operation_key;
            if (others.length > 0 || refusedAsHeld || compareMoney(held.amount, amount) !== 0) {
              return refuse("refund_processor_mismatch");
            }
            return {
              outcome: "at-processor",
              refundId,
              processorRefundReference: await closeAtProcessor(held.processorRefundReference),
            };
          }
          // The processor holds no refund for this request. Everything it has refunded on the payment
          // must be recorded here, or be another request still on its way, before this one is sent.
          const { state: payment } = await paymentAggregate(transaction.eventStore).repository.load(
            `payments.payment-${paymentId}`,
          );
          const accountedFor = payment.refundRequests
            .filter((request) => request.refundId !== refundId)
            .reduce((total, request) => addMoney(total, request.amount), payment.refundedAmount);
          if (compareMoney(atProcessor.refundedAmount, accountedFor) > 0) {
            return refuse("refund_processor_unrecorded_refunds");
          }

          // The same key is kept only while repeating the first request is still safe and the
          // processor has not refused it for good. Otherwise the confirmed absence of a refund makes
          // a new recorded key safe. The amount never changes.
          const sameKey =
            refund.status === "requested" &&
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
        },
      );

      if (decision.outcome !== "not-parked") {
        const refusedResume = decision.outcome === "refused";
        await recordPaymentReconciliationRun(deps.db, {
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
            idempotency_key: decision.outcome === "resumed" ? decision.idempotencyKey : null,
            processor_refund_reference:
              decision.outcome === "at-processor" || decision.outcome === "completed"
                ? decision.processorRefundReference
                : null,
          },
          startedAt,
          completedAt: new Date().toISOString(),
        });
      }
      return decision;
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
