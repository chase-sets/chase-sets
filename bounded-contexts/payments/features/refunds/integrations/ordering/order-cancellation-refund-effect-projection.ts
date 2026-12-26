import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PaymentId } from "@chase-sets/primitives/typed-ids";
import { moneyToCents, centsToMoneyAmount } from "@chase-sets/primitives/money";
import type { RefundId } from "../../../../support/runtime-support/common";
import type { RefundServices } from "../../api/runtime";
import { refundIdForCancelledOrder } from "../../domain/causation";
import {
  awaitOrderInputForRefundEffect,
  decideOrderRefundEffectsInTurn,
  readCapturedPaymentForRefundEffect,
  reserveRefundForEffect,
} from "../refund-effect-retry";
import {
  deliverRefundEffectEvent,
  type RefundEffectDecider,
  type RefundEffectDecisionEvent,
} from "../refund-effect-waits";
import {
  listOrderPaymentInputs,
  orderCancellationIsRead,
  type OrderPaymentInputRow,
  type PaymentDetailRow,
} from "../../../payments/read-model/queries";

type CapturedPaymentForCancellationRefund = Pick<
  PaymentDetailRow,
  "payment_id" | "order_ids" | "marketplace_checkout_fee_amount" | "order_refund_caps" | "order_refunded_amounts"
>;

type PaymentOrderInputForRefund = Pick<OrderPaymentInputRow, "order_id" | "total_amount">;

function orderMoneyAmount(entries: readonly { orderId: string; amount: string }[] | undefined, orderId: string) {
  return entries?.find((entry) => entry.orderId === orderId)?.amount ?? "0.00";
}

function remainingRefundableOrderAmount(
  payment: CapturedPaymentForCancellationRefund,
  orderId: string,
  fallbackCap: string,
) {
  const cap = payment.order_refund_caps.length > 0 ? orderMoneyAmount(payment.order_refund_caps, orderId) : fallbackCap;
  const refunded = orderMoneyAmount(payment.order_refunded_amounts, orderId);
  const remainingCents = moneyToCents(cap) - moneyToCents(refunded);
  return centsToMoneyAmount(remainingCents < 0n ? 0n : remainingCents);
}

/** The orders among these whose cancellation this projection has already decided on once. */
async function ordersWithCancellationEffect(db: PgQueryable, orderIds: readonly string[]): Promise<Set<string>> {
  if (orderIds.length === 0) {
    return new Set();
  }

  const result = await db.query<{ order_id: string }>(
    `SELECT order_id
     FROM payments_order_cancellation_refund_effects
     WHERE order_id = ANY($1::text[])`,
    [orderIds],
  );

  return new Set(result.rows.map((row) => row.order_id));
}

function orderTotalsFromInputs(orderInputs: ReadonlyMap<string, PaymentOrderInputForRefund>): Map<string, number> {
  return new Map([...orderInputs.values()].map((row) => [row.order_id, Number(moneyToCents(row.total_amount))]));
}

function allocateCheckoutFeeCents(
  params: Readonly<{
    orderId: string;
    paymentOrderIds: readonly string[];
    orderTotals: ReadonlyMap<string, number>;
    checkoutFeeCents: number;
  }>,
) {
  if (params.checkoutFeeCents <= 0) {
    return 0;
  }

  const orderedIds = params.paymentOrderIds.filter((orderId) => params.orderTotals.has(orderId));
  const totalCents = orderedIds.reduce((sum, orderId) => sum + (params.orderTotals.get(orderId) ?? 0), 0);
  if (orderedIds.length === 0 || totalCents <= 0) {
    return 0;
  }

  let allocatedBeforeTarget = 0;
  for (const orderId of orderedIds) {
    const isLast = orderId === orderedIds[orderedIds.length - 1];
    const allocation = isLast
      ? params.checkoutFeeCents - allocatedBeforeTarget
      : Math.floor(((params.orderTotals.get(orderId) ?? 0) * params.checkoutFeeCents) / totalCents);
    if (orderId === params.orderId) {
      return allocation;
    }
    allocatedBeforeTarget += allocation;
  }

  return 0;
}

async function claimCancellationRefundEffect(
  db: PgQueryable,
  params: Readonly<{
    orderId: string;
    paymentId: string | null;
    refundId?: RefundId | null;
    amount: string | null;
    status: string;
    failureMessage?: string | null;
    now: string;
  }>,
) {
  const result = await db.query<{ order_id: string; refund_id: string | null }>(
    `INSERT INTO payments_order_cancellation_refund_effects (
       order_id,
       payment_id,
       refund_id,
       requested_amount,
       status,
       failure_message,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (order_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         refund_id = COALESCE(payments_order_cancellation_refund_effects.refund_id, EXCLUDED.refund_id),
         requested_amount = EXCLUDED.requested_amount,
         status = EXCLUDED.status,
         failure_message = EXCLUDED.failure_message,
         updated_at = EXCLUDED.updated_at
     WHERE (payments_order_cancellation_refund_effects.status IN ('skipped', 'failed')
            AND EXCLUDED.status = 'processing')
        OR payments_order_cancellation_refund_effects.status = 'awaiting-source'
     RETURNING order_id, refund_id`,
    [
      params.orderId,
      params.paymentId,
      params.refundId ?? null,
      params.amount,
      params.status,
      params.failureMessage ?? null,
      params.now,
    ],
  );

  return (result.rows[0]?.refund_id ?? null) as RefundId | null;
}

async function issueCancellationRefund(
  db: PgQueryable,
  refunds: RefundServices,
  params: Readonly<{
    payment: CapturedPaymentForCancellationRefund;
    orderId: string;
    orderInput: Readonly<{ total_amount: string }>;
    now: string;
    tenantId: EventStoreContext["tenantId"];
    audit: EventStoreContext["audit"];
    trace: EventStoreContext["trace"];
  }>,
) {
  const orderInputs = await listOrderPaymentInputs(db, params.payment.order_ids);
  const orderTotals = orderTotalsFromInputs(orderInputs);
  const checkoutFeeCents = Number(moneyToCents(params.payment.marketplace_checkout_fee_amount));
  const allocatedCheckoutFeeCents = allocateCheckoutFeeCents({
    orderId: params.orderId,
    paymentOrderIds: params.payment.order_ids,
    orderTotals,
    checkoutFeeCents,
  });
  const amount = centsToMoneyAmount(moneyToCents(params.orderInput.total_amount) + BigInt(allocatedCheckoutFeeCents));
  const amountCents = moneyToCents(amount);
  const remainingCents = moneyToCents(remainingRefundableOrderAmount(params.payment, params.orderId, amount));
  const refundableAmount = centsToMoneyAmount(amountCents < remainingCents ? amountCents : remainingCents);
  if (moneyToCents(refundableAmount) <= 0) {
    await claimCancellationRefundEffect(db, {
      orderId: params.orderId,
      paymentId: params.payment.payment_id,
      amount: null,
      status: "skipped",
      failureMessage: "Order has no remaining refundable amount.",
      now: params.now,
    });
    return;
  }

  const claimed = await claimCancellationRefundEffect(db, {
    orderId: params.orderId,
    paymentId: params.payment.payment_id,
    refundId: refundIdForCancelledOrder(params.orderId) as RefundId,
    amount: refundableAmount,
    status: "processing",
    now: params.now,
  });
  if (!claimed) {
    return;
  }

  // A refund that cannot be reserved fails this decision as a whole, so nothing half-recorded is
  // left behind. A payment that is not ready yet puts the decision off; any other refusal stops
  // the order's events until an operator has looked at it.
  const result = await reserveRefundForEffect(() =>
    refunds.issueRefund(
      {
        refundId: claimed,
        paymentId: params.payment.payment_id as PaymentId,
        orderIds: [params.orderId],
        amount: refundableAmount,
        reason: `Self-service purchase cancellation for order ${params.orderId}.`,
        capToRemainingRefundable: true,
      },
      {
        tenantId: params.tenantId,
        audit: params.audit,
        trace: params.trace,
      },
    ),
  );

  if (result.outcome === "not-refundable") {
    await db.query(
      `UPDATE payments_order_cancellation_refund_effects
       SET status = 'skipped',
           failure_message = $2,
           updated_at = $3
       WHERE order_id = $1
         AND status = 'processing'`,
      [params.orderId, result.reason, new Date().toISOString()],
    );
    return;
  }

  if (result.outcome === "parked") {
    // The refund waits for an operator to resume it. Later events of the order still go through.
    await db.query(
      `UPDATE payments_order_cancellation_refund_effects
       SET status = 'manual-review',
           refund_id = $2,
           requested_amount = $3,
           failure_message = $4,
           updated_at = $5
       WHERE order_id = $1
         AND status = 'processing'`,
      [params.orderId, result.refundId, result.amount, result.reason, new Date().toISOString()],
    );
    return;
  }

  if (result.outcome === "reserved") {
    // The refund is recorded with a fixed amount and is submitted after this event commits. The
    // effect stays in progress until the processor has it, so a redelivery never reserves again.
    await db.query(
      `UPDATE payments_order_cancellation_refund_effects
       SET refund_id = $2,
           requested_amount = $3,
           updated_at = $4
       WHERE order_id = $1
         AND status = 'processing'`,
      [params.orderId, result.refundId, result.amount, new Date().toISOString()],
    );
    return;
  }

  await db.query(
    `UPDATE payments_order_cancellation_refund_effects
     SET refund_id = $2,
         requested_amount = $3,
         status = 'refund-requested',
         failure_message = NULL,
         updated_at = $4
     WHERE order_id = $1
       AND status = 'processing'`,
    [params.orderId, result.refundId, result.amount, new Date().toISOString()],
  );
}

const CANCELLED = "ordering.order.cancelled";
const CAPTURED = "payments.payment-captured";

type PaymentCapturedData = Readonly<{
  paymentId: string;
  orderIds?: string[];
  marketplaceCheckoutFeeAmount: string;
  capturedAt: string;
  orderRefundCaps?: CapturedPaymentForCancellationRefund["order_refund_caps"];
}>;

type OrderCancelledData = Readonly<{ orderId: string; cancelledAt: string }>;

// Each event's payload is read in one place, for its delivery and for its decision.
const orderCancelledData = (event: Readonly<{ data: unknown }>) => event.data as OrderCancelledData;
const paymentCapturedData = (event: Readonly<{ data: unknown }>) => event.data as PaymentCapturedData;

/**
 * Decides the refund of a cancelled order from what Payments has read of the order and of its
 * payment. Both are written by projections that run on their own, so each is waited for instead of
 * being taken as absent: an order whose cancellation is not read yet, or a capture that is recorded
 * and not on the payment page yet, puts the decision off.
 */
async function decideCancelledOrderRefund(db: PgQueryable, refunds: RefundServices, event: RefundEffectDecisionEvent) {
  const data = orderCancelledData(event);
  const orderInput = (await listOrderPaymentInputs(db, [data.orderId])).get(data.orderId);
  if (!orderInput || !orderCancellationIsRead(orderInput)) {
    return awaitOrderInputForRefundEffect(data.orderId, "the cancellation");
  }
  const payment = await readCapturedPaymentForRefundEffect(db, refunds, {
    orderId: data.orderId,
    buyerAccountId: orderInput.buyer_account_id ?? null,
  });
  if (!payment) {
    // No capture is recorded for the order. One recorded later finds the order cancelled and
    // takes this claim over, so an order that was never paid ends here.
    await claimCancellationRefundEffect(db, {
      orderId: data.orderId,
      paymentId: null,
      amount: null,
      status: "skipped",
      failureMessage: "Captured payment was not found for self-service cancellation.",
      now: data.cancelledAt,
    });
    return;
  }

  await issueCancellationRefund(db, refunds, {
    payment,
    orderId: data.orderId,
    orderInput,
    now: data.cancelledAt,
    tenantId: event.tenantId,
    audit: event.audit,
    trace: event.trace,
  });
}

/** Decides the refund of one cancelled order of a payment whose capture is delivered. */
async function decideCapturedPaymentRefund(
  db: PgQueryable,
  refunds: RefundServices,
  event: RefundEffectDecisionEvent,
  orderId: string,
) {
  const data = paymentCapturedData(event);
  const orderInput = (await listOrderPaymentInputs(db, [orderId])).get(orderId);
  if (!orderInput) {
    return awaitOrderInputForRefundEffect(orderId, "the creation");
  }
  await issueCancellationRefund(db, refunds, {
    payment: {
      payment_id: data.paymentId,
      order_ids: data.orderIds ?? [],
      marketplace_checkout_fee_amount: data.marketplaceCheckoutFeeAmount,
      order_refund_caps: data.orderRefundCaps ?? [],
      order_refunded_amounts: [],
    },
    orderId,
    orderInput,
    now: data.capturedAt,
    tenantId: event.tenantId,
    audit: event.audit,
    trace: event.trace,
  });
}

/** How cancellation refund effects decide an event for one order, on delivery and when a waiting one is taken up. */
export function createPaymentsOrderCancellationRefundEffectDecider(
  db: PgQueryable,
  refunds: RefundServices,
  options: Pick<RefundEffectDecider, "retryDelaysMs"> = {},
): RefundEffectDecider {
  return {
    ...options,
    kind: "cancellation",
    owner: refunds,
    async decide(orderId, event) {
      if (event.type === CANCELLED) return decideCancelledOrderRefund(db, refunds, event);
      if (event.type === CAPTURED) return decideCapturedPaymentRefund(db, refunds, event, orderId);
      throw new Error(`Cancellation refund effects do not decide on ${event.type}.`);
    },
  };
}

export function buildPaymentsOrderCancellationRefundEffectHandlers(
  db: PgQueryable,
  refunds: RefundServices,
  options: Pick<RefundEffectDecider, "retryDelaysMs"> = {},
): ProjectorHandlerMap {
  const decider = createPaymentsOrderCancellationRefundEffectDecider(db, refunds, options);
  return {
    [CANCELLED]: async (event) => {
      const data = orderCancelledData(event);
      const askAgain = await deliverRefundEffectEvent(
        db,
        decider,
        { kind: "cancellation", key: data.orderId },
        { ...event, type: CANCELLED },
      );
      if (askAgain) throw askAgain;
    },
    [CAPTURED]: async (event) => {
      const data = paymentCapturedData(event);
      const orderIds = data.orderIds ?? [];
      await decideOrderRefundEffectsInTurn(db, orderIds);
      const [orderInputs, decidedOrders] = await Promise.all([
        listOrderPaymentInputs(db, orderIds),
        ordersWithCancellationEffect(db, orderIds),
      ]);
      // An order is known to be cancelled when its cancellation is read, or when this projection has
      // already decided on that cancellation: the read can be cleared for a while when the order is
      // read again from its first event. An order whose cancellation is read later is refunded when
      // the cancellation is delivered, which then finds this capture recorded.
      const cancelledOrderIds = orderIds.filter((orderId) => {
        const orderInput = orderInputs.get(orderId);
        return decidedOrders.has(orderId) || (orderInput !== undefined && orderCancellationIsRead(orderInput));
      });

      // Each order is decided on its own, so one that has to wait does not hold the others.
      let askAgain: Error | null = null;
      for (const orderId of new Set(cancelledOrderIds)) {
        const again = await deliverRefundEffectEvent(
          db,
          decider,
          { kind: "cancellation", key: orderId },
          { ...event, type: CAPTURED },
        );
        askAgain ??= again;
      }
      if (askAgain) throw askAgain;
    },
  };
}
