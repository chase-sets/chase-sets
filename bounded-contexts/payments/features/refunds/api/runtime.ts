import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { isProviderRefusal } from "@chase-sets/http/provider-errors";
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
import type { PaymentProcessorGateway } from "@chase-sets/payment-processing";
import {
  enqueueWebhookProviderOperation,
  getPaymentById,
  getPaymentProviderOperationStatus,
  listPaymentProviderOperationsNeedingReconciliation,
  recordPaymentProviderOperationFailed,
  recordPaymentProviderOperationSucceeded,
  type PaymentProviderOperationRow,
} from "../../payments/read-model/queries";
import { withPaymentLock, type PaymentTransactionRunner } from "../../payments/api/webhook-transaction";
import {
  buildRefundTransactionalEmailProjectionHandlers,
  PAYMENTS_REFUND_TRANSACTIONAL_EMAIL_PROJECTION,
} from "../integrations/transactional-email/transactional-email-projector";
import {
  MAX_REFUND_EFFECT_ATTEMPTS,
  parkRefundEffect,
  recordRefundEffectAttemptFailed,
  recordRefundEffectSubmitted,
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
 * Distinguishes the three refund outcomes so a caller (e.g. a refund effect
 * projection) can react precisely: a `requested` refund reached the processor
 * and must be marked in-flight; a `reserved` refund is recorded with a fixed
 * amount and processor idempotency key but the processor has not confirmed it
 * yet, so it stays in progress and Payment reconciliation submits the same
 * request again until the outcome is known; a `not-refundable` refund had no
 * remaining refundable balance on the order and must be skipped rather than
 * issued. The `amount` is the amount reserved for the processor (possibly
 * clamped below the requested amount to the order's cumulative remaining
 * refundable).
 */
export type IssueRefundOutcome =
  | Readonly<{ outcome: "requested"; refundId: RefundId; version: number; amount: string }>
  | Readonly<{ outcome: "reserved"; refundId: RefundId; version: number; amount: string }>
  | Readonly<{ outcome: "not-refundable"; refundId: RefundId; reason: string }>;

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
  if (!payment) {
    throw new PaymentsDomainError("Payment not found.");
  }
  if (payment.status !== "captured" && payment.status !== "partially-refunded") {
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
/** The provider operation, and processor idempotency key, that submits a refund reserved by a refund effect. */
export const refundEffectOperationKey = (refundId: string) => `${refundOperationKeyPrefix}${refundId}`;

// A processor keeps an idempotency key for at least a day. Past that an unanswered request can
// no longer be repeated safely, because the same key could create a second refund.
const REFUND_RESUBMISSION_WINDOW_MS = 23 * 60 * 60 * 1000;

type RefundSubmissionDeps = Readonly<{
  db: PgQueryable;
  eventStore: EventStore;
  processorGateway: PaymentProcessorGateway;
}>;

/**
 * Submits a refund that a refund effect reserved, using the amount and idempotency key fixed
 * when it was reserved, so repeating it can never create a second or a different refund.
 *
 * Returns null once the processor has the refund. Throws while the outcome is still unknown or
 * refused and attempts remain, leaving the operation pending for the next reconciliation pass.
 * Returns the reason when the refund is parked for an operator instead: after
 * `MAX_REFUND_EFFECT_ATTEMPTS` submissions, or once it is too old to repeat safely.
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

  if (state.status === "issued") {
    await recordRefundEffectSubmitted(deps.db, { ...effect, amount: state.amount, now: new Date().toISOString() });
    await recordPaymentProviderOperationSucceeded(deps.db, {
      operationKey: operation.operation_key,
      providerObjectReference: state.processorRefundReference ?? target,
    });
    return null;
  }
  if (state.status !== "requested") {
    return park(
      `Refund ${refundId} was refused by the payment processor and needs manual review: ${state.failureMessage ?? "no reason was given"}`,
    );
  }
  const age = Date.now() - new Date(operation.created_at).getTime();
  if (!(age < REFUND_RESUBMISSION_WINDOW_MS)) {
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
    const attempts = await recordRefundEffectAttemptFailed(deps.db, { ...effect, failureMessage, now: failedAt });
    if (attempts === null || attempts < MAX_REFUND_EFFECT_ATTEMPTS) throw error;
    // Only a refusal is a known outcome. Without an answer the refund may still have gone
    // through, so it stays requested and the processor's own report can still complete it.
    if (isProviderRefusal(error)) {
      await commandHandler({
        streamId,
        command: {
          type: "RecordRefundFailure",
          processorStatus: "failed",
          failureCode: null,
          failureMessage,
          failedAt,
        },
        context,
      });
    }
    return park(
      `Refund ${refundId} was not completed after ${attempts} attempts and needs manual review: ${failureMessage}`,
    );
  }

  await recordRefundEffectSubmitted(deps.db, { ...effect, amount: state.amount, now: new Date().toISOString() });
  await recordPaymentProviderOperationSucceeded(deps.db, {
    operationKey: operation.operation_key,
    providerObjectReference: created.processorRefundReference,
  });
  return null;
}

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
      if (operationStatus === "failed" || reserved.refundStatus === "failed") {
        throw new PaymentsDomainError(`Refund ${refundId} was not completed and needs manual review.`);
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
