import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PaymentId } from "@chase-sets/primitives/typed-ids";
import type { SupportRequestReturnDecidedPayload } from "@chase-sets/event-core/public-event-payloads";
import { normalizeSupportRequestRefundReleasedV1 } from "@chase-sets/event-core/platform-coverage-facts";
import type { RefundId } from "../../../../support/runtime-support/common";
import type { RefundServices } from "../../api/runtime";
import type { RefundCausationInput } from "../../domain/causation";
import { refundIdForRemedy, refundIdForSupportRequest } from "../../domain/causation";
import {
  awaitOrderInputForRefundEffect,
  readCapturedPaymentForRefundEffect,
  reserveRefundForEffect,
} from "../refund-effect-retry";
import {
  decideRefundEffectInTurn,
  deliverRefundEffectEvent,
  type RefundEffectDecider,
  type RefundEffectDecisionEvent,
} from "../refund-effect-waits";
import { getOrderPaymentInput, recordPaymentReconciliationRun } from "../../../payments/read-model/queries";
import {
  moneyToCents,
  centsToMoneyAmount,
  compareMoneyAmounts,
  normalizeMoneyAmount,
  tryMoneyToCents,
} from "@chase-sets/primitives/money";
// `cancel-order` is intentionally excluded: it is driven through order
// cancellation (ordering emits `ordering.order.cancelled`, which the
// cancellation refund effect handles), so the buyer is refunded — including the
// checkout fee — only once the order actually transitions to cancelled and its
// inventory holds are released.
const refundResolutionTypes = new Set(["full-refund", "partial-refund", "return-for-refund"]);
/** Structured, non-free-form reason carried as refund causation when a platform-coverage remedy releases its refund. */
const REMEDY_REFUND_RELEASED_REASON_CODE = "platform-coverage-remedy-refund-released";
/**
 * `return-for-refund` records a pending refund effect instead of issuing one
 * immediately: the buyer is not refunded until the returned item's delivery
 * is recorded (`support.support-request.return-delivered`) and the 5-day
 * inspection window elapses without a seller condition dispute
 * (`support.support-request.return-refund-released`). Every other resolution
 * type keeps issuing its refund immediately at resolution time.
 */
const immediateRefundResolutionTypes = new Set(["full-refund", "partial-refund"]);
function compareMoney(left: string, right: string) {
  moneyToCents(left);
  moneyToCents(right);
  return compareMoneyAmounts(left, right);
}
function minMoney(left: string, right: string) {
  return normalizeMoneyAmount(compareMoney(left, right) <= 0 ? left : right);
}
function clampMoneyDifference(left: string, right: string) {
  const remainingCents = moneyToCents(left) - moneyToCents(right);
  const clampedCents = remainingCents < 0n ? 0n : remainingCents;
  return centsToMoneyAmount(clampedCents);
}

function orderMoneyAmount(entries: readonly { orderId: string; amount: string }[] | undefined, orderId: string) {
  return entries?.find((entry) => entry.orderId === orderId)?.amount ?? "0.00";
}

function remainingRefundableOrderAmount(
  payment: Readonly<{
    order_refund_caps: readonly { orderId: string; amount: string }[];
    order_refunded_amounts: readonly { orderId: string; amount: string }[];
  }>,
  orderId: string,
  fallbackCap: string,
) {
  const cap = payment.order_refund_caps.length > 0 ? orderMoneyAmount(payment.order_refund_caps, orderId) : fallbackCap;
  const refunded = orderMoneyAmount(payment.order_refunded_amounts, orderId);
  return clampMoneyDifference(cap, refunded);
}

/**
 * The captured payment and the total of the order a support refund is for, or null when no captured
 * payment is recorded for it. Both are written by projections that run on their own, so a capture
 * that is recorded and not on the payment page yet, or an order with a captured payment that
 * Payments has not read yet, puts the decision off instead of being taken as absent.
 */
async function readOrderForSupportRefund(db: PgQueryable, refunds: RefundServices, orderId: string) {
  const orderInput = await getOrderPaymentInput(db, orderId);
  const payment = await readCapturedPaymentForRefundEffect(db, refunds, {
    orderId,
    buyerAccountId: orderInput?.buyer_account_id ?? null,
  });
  if (!payment) return null;
  if (!orderInput) return awaitOrderInputForRefundEffect(orderId, "the creation");
  return { payment, orderInput };
}

export function createPaymentsSupportRefundEffectId(supportRequestId: string): string {
  return `sre_${supportRequestId.replace(/^sup_/, "")}`;
}

async function insertSkippedSupportRefundEffect(
  db: PgQueryable,
  params: Readonly<{
    supportRequestId: string;
    orderId: string;
    paymentId: string | null;
    resolutionType: string;
    failureMessage: string;
    now: string;
  }>,
) {
  await db.query(
    `INSERT INTO payments_support_refund_effects (
       support_request_id,
       refund_effect_id,
       order_id,
       payment_id,
       resolution_type,
       requested_amount,
       status,
       failure_message,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, NULL, 'skipped', $6, $7, $7)
     ON CONFLICT (support_request_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         resolution_type = EXCLUDED.resolution_type,
         requested_amount = NULL,
         status = EXCLUDED.status,
         failure_message = EXCLUDED.failure_message,
         updated_at = EXCLUDED.updated_at
     WHERE payments_support_refund_effects.status = 'awaiting-source'`,
    [
      params.supportRequestId,
      createPaymentsSupportRefundEffectId(params.supportRequestId),
      params.orderId,
      params.paymentId,
      params.resolutionType,
      params.failureMessage,
      params.now,
    ],
  );
}

async function claimSupportRefundEffect(
  db: PgQueryable,
  params: Readonly<{
    supportRequestId: string;
    orderId: string;
    paymentId: string;
    refundId: RefundId;
    resolutionType: string;
    amount: string;
    now: string;
  }>,
) {
  const result = await db.query<{ support_request_id: string; refund_id: string }>(
    `INSERT INTO payments_support_refund_effects (
       support_request_id,
       refund_effect_id,
       order_id,
       payment_id,
       refund_id,
       resolution_type,
       requested_amount,
       status,
       failure_message,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing', NULL, $8, $8)
     ON CONFLICT (support_request_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         refund_id = COALESCE(payments_support_refund_effects.refund_id, EXCLUDED.refund_id),
         resolution_type = EXCLUDED.resolution_type,
         requested_amount = EXCLUDED.requested_amount,
         status = EXCLUDED.status,
         failure_message = NULL,
         updated_at = EXCLUDED.updated_at
     WHERE payments_support_refund_effects.status IN ('failed', 'awaiting-source')
     RETURNING support_request_id, refund_id`,
    [
      params.supportRequestId,
      createPaymentsSupportRefundEffectId(params.supportRequestId),
      params.orderId,
      params.paymentId,
      params.refundId,
      params.resolutionType,
      params.amount,
      params.now,
    ],
  );

  return (result.rows[0]?.refund_id ?? null) as RefundId | null;
}

/** First-time pending-return insert at resolution time; a replay of the same resolved event must not clobber later gate progress. */
async function insertPendingReturnRefundEffect(
  db: PgQueryable,
  params: Readonly<{
    supportRequestId: string;
    orderId: string;
    paymentId: string;
    amount: string;
    now: string;
  }>,
) {
  await db.query(
    `INSERT INTO payments_support_refund_effects (
       support_request_id,
       refund_effect_id,
       order_id,
       payment_id,
       resolution_type,
       requested_amount,
       status,
       failure_message,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, 'return-for-refund', $5, 'awaiting-return', NULL, $6, $6)
     ON CONFLICT (support_request_id) DO UPDATE
     SET payment_id = EXCLUDED.payment_id,
         resolution_type = EXCLUDED.resolution_type,
         requested_amount = EXCLUDED.requested_amount,
         status = EXCLUDED.status,
         failure_message = NULL,
         updated_at = EXCLUDED.updated_at
     WHERE payments_support_refund_effects.status = 'awaiting-source'`,
    [
      params.supportRequestId,
      createPaymentsSupportRefundEffectId(params.supportRequestId),
      params.orderId,
      params.paymentId,
      params.amount,
      params.now,
    ],
  );
  await db.query(
    `UPDATE payments_support_refund_effects effect
     SET return_shipping_deduction_amount = source.postage_amount,
         updated_at = GREATEST(effect.updated_at, source.updated_at)
     FROM payments_return_label_sources source
     WHERE effect.support_request_id = $1
       AND source.support_request_id = effect.support_request_id
       AND source.cost_payer = 'buyer'
       AND source.label_status = 'ready'`,
    [params.supportRequestId],
  );
}

/** Opens the gate for a claimed (but not yet issued) return refund; guarded so a replay after a successful claim is a no-op, matching `claimSupportRefundEffect`'s retry semantics. */
async function claimReturnRefundRelease(
  db: PgQueryable,
  params: Readonly<{ supportRequestId: string; refundId: RefundId; now: string }>,
) {
  const result = await db.query<{ refund_id: string }>(
    `UPDATE payments_support_refund_effects
     SET refund_id = COALESCE(refund_id, $2),
         status = 'processing',
         failure_message = NULL,
         updated_at = $3
     WHERE support_request_id = $1
       AND status IN ('return-received', 'return-condition-disputed')
     RETURNING refund_id`,
    [params.supportRequestId, params.refundId, params.now],
  );

  return (result.rows[0]?.refund_id ?? null) as RefundId | null;
}

/**
 * Opens the gate for a platform-coverage remedy refund. The refund id is derived
 * from the stable remedy id (not request timing), so a redelivered release resolves
 * to the same refund and the provider is invoked at most once. The claim is guarded
 * to statuses that have not yet reached the provider so a replay after a successful
 * claim is a no-op, and it returns the row's order/payment binding recorded when the
 * case was resolved.
 */
async function claimRemedyRefundRelease(
  db: PgQueryable,
  params: Readonly<{ supportRequestId: string; refundId: RefundId; now: string }>,
) {
  const result = await db.query<{ order_id: string; payment_id: string | null; refund_id: string | null }>(
    `UPDATE payments_support_refund_effects
     SET refund_id = COALESCE(refund_id, $2),
         status = 'processing',
         failure_message = NULL,
         updated_at = $3
     WHERE support_request_id = $1
       AND payment_id IS NOT NULL
       AND status NOT IN ('processing', 'refund-requested', 'skipped', 'manual-review')
     RETURNING order_id, payment_id, refund_id`,
    [params.supportRequestId, params.refundId, params.now],
  );

  const row = result.rows[0];
  if (!row || !row.payment_id) {
    return null;
  }
  return {
    orderId: row.order_id,
    paymentId: row.payment_id,
    refundId: (row.refund_id ?? params.refundId) as RefundId,
  };
}

async function markRemedyRefundManualReview(
  db: PgQueryable,
  params: Readonly<{ supportRequestId: string; failureMessage: string; now: string }>,
) {
  await db.query(
    `UPDATE payments_support_refund_effects
     SET status = 'manual-review',
         failure_message = $2,
         updated_at = $3
     WHERE support_request_id = $1
       AND status NOT IN ('refund-requested', 'processing')`,
    [params.supportRequestId, params.failureMessage, params.now],
  );
}

/**
 * Puts a remedy whose refund is not made in front of an operator. Payments makes one refund for a support request, and
 * a remedy has its own amount and its own split between the seller and the platform, so it is never taken for another
 * refund. The record is named after the remedy: a release delivered again adds nothing.
 */
async function recordRemedyRefundNotMade(
  db: PgQueryable,
  fact: ReturnType<typeof supportRefundReleasedFact>,
  effect: Readonly<{ orderId: string | null; refundId: string | null; status: string | null }>,
  reason: string,
) {
  await recordPaymentReconciliationRun(db, {
    reconciliationRunId: `rec_remedy_${fact.remedyId.replace(/^rmd_/, "")}`,
    kind: "support-remedy-refund-not-made",
    checked: 1,
    attention: 1,
    status: "attention-required",
    summary: {
      support_request_id: fact.supportRequestId,
      order_id: effect.orderId,
      remedy_id: fact.remedyId,
      coverage_id: fact.coverageId,
      refund_amount: fact.refundAmount,
      seller_funded_amount: fact.allocation.sellerFundedAmount,
      platform_funded_amount: fact.allocation.platformFundedAmount,
      currency_code: fact.currencyCode,
      refund_id: effect.refundId,
      effect_status: effect.status,
      reason,
    },
    startedAt: fact.occurredAt,
    completedAt: fact.occurredAt,
  });
}

async function issueClaimedRefund(
  db: PgQueryable,
  refunds: RefundServices,
  params: Readonly<{
    supportRequestId: string;
    paymentId: string;
    refundId: RefundId;
    orderId: string;
    amount: string;
    reason: string;
    causation?: RefundCausationInput | null;
    capToRemainingRefundable?: boolean;
    context: EventStoreContext;
  }>,
) {
  // A refund that cannot be reserved fails this decision as a whole, so nothing half-recorded is
  // left behind. A payment that is not ready yet puts the decision off; any other refusal stops
  // the request's events until an operator has looked at it.
  const result = await reserveRefundForEffect(() =>
    refunds.issueRefund(
      {
        refundId: params.refundId,
        paymentId: params.paymentId as PaymentId,
        orderIds: [params.orderId],
        amount: params.amount,
        reason: params.reason,
        causation: params.causation ?? null,
        capToRemainingRefundable: params.capToRemainingRefundable ?? false,
      },
      params.context,
    ),
  );

  if (result.outcome === "not-refundable") {
    await db.query(
      `UPDATE payments_support_refund_effects
       SET status = 'skipped',
           failure_message = $2,
           updated_at = $3
       WHERE support_request_id = $1
         AND status = 'processing'`,
      [params.supportRequestId, result.reason, new Date().toISOString()],
    );
    return;
  }

  if (result.outcome === "parked") {
    // The refund waits for an operator to resume it. Later events of the request still go through.
    await db.query(
      `UPDATE payments_support_refund_effects
       SET status = 'manual-review',
           payment_id = $2,
           refund_id = $3,
           requested_amount = $4,
           failure_message = $5,
           updated_at = $6
       WHERE support_request_id = $1
         AND status = 'processing'`,
      [
        params.supportRequestId,
        params.paymentId,
        result.refundId,
        result.amount,
        result.reason,
        new Date().toISOString(),
      ],
    );
    return;
  }

  if (result.outcome === "reserved") {
    // The refund is recorded with a fixed amount and is submitted after this event commits. The
    // effect stays in progress until the processor has it, so a redelivery never reserves again.
    await db.query(
      `UPDATE payments_support_refund_effects
       SET payment_id = $2,
           refund_id = $3,
           requested_amount = $4,
           updated_at = $5
       WHERE support_request_id = $1
         AND status = 'processing'`,
      [params.supportRequestId, params.paymentId, result.refundId, result.amount, new Date().toISOString()],
    );
    return;
  }

  await db.query(
    `UPDATE payments_support_refund_effects
     SET payment_id = $2,
         refund_id = $3,
         requested_amount = $4,
         status = 'refund-requested',
         failure_message = NULL,
         updated_at = $5
     WHERE support_request_id = $1`,
    [params.supportRequestId, params.paymentId, result.refundId, result.amount, new Date().toISOString()],
  );
}

/**
 * Waits until no refund decision of the label's support request is under way. A decision copies the
 * postage of a label that is ready, and Payment reconciliation can make one while a label report is
 * delivered. Without a turn each could miss what the other wrote, and the buyer's postage with it.
 */
async function takeReturnLabelTurn(db: PgQueryable, returnShipmentId: string): Promise<void> {
  const source = await db.query<{ support_request_id: string }>(
    `SELECT support_request_id
     FROM payments_return_label_sources
     WHERE return_shipment_id = $1`,
    [returnShipmentId],
  );
  const supportRequestId = source.rows[0]?.support_request_id;
  if (supportRequestId) await decideRefundEffectInTurn(db, "support", supportRequestId);
}

/** What a return label costs the buyer is kept as it is reported. These never decide a refund. */
function supportReturnLabelHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "fulfillment.return-shipment.requested.v2": async (event) => {
      const data = event.data as {
        returnShipmentId: string;
        supportRequestId: string;
        costPayer: string;
        requestedAt: string;
      };
      await db.query(
        `INSERT INTO payments_return_label_sources (
           return_shipment_id, support_request_id, cost_payer, updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (return_shipment_id) DO NOTHING`,
        [data.returnShipmentId, data.supportRequestId, data.costPayer, data.requestedAt],
      );
    },
    "fulfillment.return-shipment.label-ready.v1": async (event) => {
      const data = event.data as {
        returnShipmentId: string;
        postageAmountCents: number | null;
        postageCurrency: string | null;
        readyAt: string;
      };
      const amount = centsToMoneyAmount(data.postageAmountCents ?? 0);
      await takeReturnLabelTurn(db, data.returnShipmentId);
      await db.query(
        `WITH source AS (
           UPDATE payments_return_label_sources
           SET postage_amount = $2::numeric,
               currency_code = $3,
               label_status = 'ready',
               updated_at = $4
           WHERE return_shipment_id = $1
           RETURNING support_request_id, cost_payer
         )
         UPDATE payments_support_refund_effects effect
         SET return_shipping_deduction_amount = $2::numeric,
             updated_at = $4
         WHERE effect.support_request_id = (SELECT support_request_id FROM source)
           AND (SELECT cost_payer FROM source) = 'buyer'
           AND effect.status IN ('awaiting-return', 'return-received', 'return-condition-disputed')`,
        [data.returnShipmentId, amount, data.postageCurrency, data.readyAt],
      );
    },
    "fulfillment.return-shipment.label-voided.v1": async (event) => {
      const data = event.data as { returnShipmentId: string; refundStatus: string; voidedAt: string };
      if (data.refundStatus.trim().toLowerCase() !== "refunded") return;
      await takeReturnLabelTurn(db, data.returnShipmentId);
      await db.query(
        `WITH source AS (
           UPDATE payments_return_label_sources
           SET postage_amount = 0,
               label_status = 'voided',
               updated_at = $2
           WHERE return_shipment_id = $1
           RETURNING support_request_id, cost_payer
         )
         UPDATE payments_support_refund_effects effect
         SET return_shipping_deduction_amount = 0,
             updated_at = $2
         WHERE effect.support_request_id = (SELECT support_request_id FROM source)
           AND (SELECT cost_payer FROM source) = 'buyer'
           AND effect.status IN ('awaiting-return', 'return-received', 'return-condition-disputed')`,
        [data.returnShipmentId, data.voidedAt],
      );
    },
  };
}

type SupportRefundDecision = (event: RefundEffectDecisionEvent) => Promise<void>;

type SupportRequestResolvedData = Readonly<{
  supportRequestId: string;
  orderId: string;
  resolution: Readonly<{
    resolutionType: string;
    refundAmount: string | null;
    summary: string;
    resolvedAt: string;
  }>;
}>;

// Each of these payloads is read in one place, for the event's delivery and for its decision.
const supportRequestResolvedData = (event: Readonly<{ data: unknown }>) => event.data as SupportRequestResolvedData;

// A release that is not valid is refused here, before any refund is decided for it.
const supportRefundReleasedFact = (event: Readonly<{ data: unknown }>) =>
  normalizeSupportRequestRefundReleasedV1(event.data as Parameters<typeof normalizeSupportRequestRefundReleasedV1>[0]);

function supportRequestIdOf(event: Readonly<{ data: unknown }>): string {
  const { data } = event;
  if (
    typeof data === "object" &&
    data !== null &&
    "supportRequestId" in data &&
    typeof data.supportRequestId === "string"
  ) {
    return data.supportRequestId;
  }
  throw new Error("The support event names no support request.");
}

function isSupportReturnDecision(data: unknown): data is SupportRequestReturnDecidedPayload {
  const keys = ["supportRequestId", "orderId", "outcome", "decidedAt"] as const;
  return (
    typeof data === "object" &&
    data !== null &&
    keys.every((key) => key in data && typeof (data as Record<string, unknown>)[key] === "string")
  );
}

/** Support's decision on a return. Whether its amount can be refunded is checked where it is used. */
function supportReturnDecisionOf({ data }: Readonly<{ data: unknown }>): SupportRequestReturnDecidedPayload {
  if (isSupportReturnDecision(data)) return data;
  throw new Error("The support decision on a return does not say what was decided for which order.");
}

/**
 * Refunds a return that came back, once. `amount` is what support decided the buyer receives, or null for
 * everything the return is worth. Neither is ever more than the order still has to refund.
 */
async function refundReturn(
  db: PgQueryable,
  refunds: RefundServices,
  event: RefundEffectDecisionEvent,
  data: Readonly<{ supportRequestId: string; orderId: string; releasedAt: string; amount: string | null }>,
): Promise<void> {
  const existing = await db.query<{
    requested_amount: string | null;
    return_shipping_deduction_amount: string;
    resolution_type: string;
  }>(
    `SELECT requested_amount::text AS requested_amount,
            return_shipping_deduction_amount::text AS return_shipping_deduction_amount,
            resolution_type
     FROM payments_support_refund_effects
     WHERE support_request_id = $1
       AND status IN ('return-received', 'return-condition-disputed')`,
    [data.supportRequestId],
  );
  const pending = existing.rows[0];
  if (!pending || !pending.requested_amount) {
    // Already released (replay), never claimed, or nothing was pending;
    // idempotent no-op either way.
    return;
  }

  const order = await readOrderForSupportRefund(db, refunds, data.orderId);
  if (!order) {
    await db.query(
      `UPDATE payments_support_refund_effects
       SET status = 'failed',
           failure_message = $2,
           updated_at = $3
       WHERE support_request_id = $1`,
      [data.supportRequestId, "Captured payment was not found when the return refund released.", data.releasedAt],
    );
    return;
  }
  const { payment, orderInput } = order;

  // Re-derive the safe-to-refund amount against live payment state: the
  // promised amount was capped once already at resolution time, but
  // other refunds on this order may have landed while the return was in
  // transit, so cap it again before ever calling issueRefund.
  const remainingOrderAmount = remainingRefundableOrderAmount(payment, data.orderId, orderInput.total_amount);
  const grossAmount = minMoney(pending.requested_amount, remainingOrderAmount);
  const returnShippingDeduction = pending.return_shipping_deduction_amount ?? "0.00";
  const refundable = clampMoneyDifference(grossAmount, returnShippingDeduction);
  // An amount support decided is what the buyer receives, so the label is not taken off it again.
  const amount = data.amount === null ? refundable : minMoney(data.amount, refundable);

  if (compareMoney(amount, "0.00") <= 0) {
    await db.query(
      `UPDATE payments_support_refund_effects
       SET status = 'skipped',
           failure_message = $2,
           updated_at = $3
       WHERE support_request_id = $1`,
      [
        data.supportRequestId,
        "Order had no remaining refundable amount when the return refund released.",
        data.releasedAt,
      ],
    );
    return;
  }

  const claimed = await claimReturnRefundRelease(db, {
    supportRequestId: data.supportRequestId,
    refundId: refundIdForSupportRequest(data.supportRequestId) as RefundId,
    now: data.releasedAt,
  });
  if (!claimed) {
    return;
  }

  await issueClaimedRefund(db, refunds, {
    supportRequestId: data.supportRequestId,
    paymentId: payment.payment_id,
    refundId: claimed,
    orderId: data.orderId,
    amount,
    reason:
      data.amount === null
        ? `Support ${data.supportRequestId}: return refund released after inspection window.`
        : `Support ${data.supportRequestId}: part of the return refund, as support decided.`,
    capToRemainingRefundable: true,
    context: { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
  });
}

/** The decisions a support request's events make about its refund, by event type. They are made in the order the events were recorded. */
function supportRefundDecisions(
  db: PgQueryable,
  refunds: RefundServices,
): Readonly<Record<string, SupportRefundDecision>> {
  return {
    "support.support-request.resolved": async (event) => {
      const data = supportRequestResolvedData(event);
      if (!refundResolutionTypes.has(data.resolution.resolutionType)) {
        return;
      }

      const order = await readOrderForSupportRefund(db, refunds, data.orderId);
      if (!order) {
        await insertSkippedSupportRefundEffect(db, {
          supportRequestId: data.supportRequestId,
          orderId: data.orderId,
          paymentId: null,
          resolutionType: data.resolution.resolutionType,
          failureMessage: "Captured payment was not found for support refund.",
          now: data.resolution.resolvedAt,
        });
        return;
      }
      const { payment, orderInput } = order;

      // A full refund can be more than the order total, because it includes the order's checkout fee.
      const remainingOrderAmount = remainingRefundableOrderAmount(payment, data.orderId, orderInput.total_amount);
      const { refundAmount } = data.resolution;
      if (
        refundAmount == null
          ? data.resolution.resolutionType === "partial-refund"
          : compareMoney(refundAmount, "0.00") <= 0
      ) {
        await insertSkippedSupportRefundEffect(db, {
          supportRequestId: data.supportRequestId,
          orderId: data.orderId,
          paymentId: payment.payment_id,
          resolutionType: data.resolution.resolutionType,
          failureMessage: "Support resolution did not include a refundable amount.",
          now: data.resolution.resolvedAt,
        });
        return;
      }

      const amount = minMoney(refundAmount ?? remainingOrderAmount, remainingOrderAmount);
      if (compareMoney(amount, "0.00") <= 0) {
        await insertSkippedSupportRefundEffect(db, {
          supportRequestId: data.supportRequestId,
          orderId: data.orderId,
          paymentId: payment.payment_id,
          resolutionType: data.resolution.resolutionType,
          failureMessage: "Order has no remaining refundable amount.",
          now: data.resolution.resolvedAt,
        });
        return;
      }

      if (!immediateRefundResolutionTypes.has(data.resolution.resolutionType)) {
        // return-for-refund: no issueRefund yet, the money gate opens on
        // support.support-request.return-refund-released.
        await insertPendingReturnRefundEffect(db, {
          supportRequestId: data.supportRequestId,
          orderId: data.orderId,
          paymentId: payment.payment_id,
          amount,
          now: data.resolution.resolvedAt,
        });
        return;
      }

      const claimed = await claimSupportRefundEffect(db, {
        supportRequestId: data.supportRequestId,
        orderId: data.orderId,
        paymentId: payment.payment_id,
        refundId: refundIdForSupportRequest(data.supportRequestId) as RefundId,
        resolutionType: data.resolution.resolutionType,
        amount,
        now: data.resolution.resolvedAt,
      });
      if (!claimed) {
        return;
      }

      await issueClaimedRefund(db, refunds, {
        supportRequestId: data.supportRequestId,
        paymentId: payment.payment_id,
        refundId: claimed,
        orderId: data.orderId,
        amount,
        reason: `Support ${data.supportRequestId}: ${data.resolution.summary}`,
        capToRemainingRefundable: true,
        context: { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
      });
    },
    "support.support-request.refund-released.v1": async (event) => {
      // Remedy-scoped refund release from a platform-covered resolution. The fact
      // carries the authorized allocation and (for platform-funded remedies) the
      // approved coverage reference; the normalizer rejects a platform-funded
      // release that lacks coverage before any provider work is attempted.
      const fact = supportRefundReleasedFact(event);

      const existing = await db.query<{
        order_id: string;
        payment_id: string | null;
        status: string;
        refund_id: string | null;
      }>(
        `SELECT order_id, payment_id, status, refund_id
         FROM payments_support_refund_effects
         WHERE support_request_id = $1`,
        [fact.supportRequestId],
      );
      const row = existing.rows[0];
      const refundId = refundIdForRemedy(fact.remedyId) as RefundId;
      const notMade = (reason: string) =>
        recordRemedyRefundNotMade(
          db,
          fact,
          {
            orderId: row?.order_id ?? null,
            refundId: row?.refund_id ?? null,
            status: row?.status ?? null,
          },
          reason,
        );
      if (!row || !row.payment_id) {
        // No captured-payment-backed effect is registered for this remedy; Payments
        // cannot resolve the original rail. Fail closed: leave the remedy's
        // refund-completion effect unsatisfied for Support to surface, never a
        // silently misdirected or duplicated refund.
        await notMade("The remedy's refund was not made, because no captured payment is recorded for it.");
        return;
      }
      const underWay = row.status === "refund-requested" || row.status === "processing";
      if (row.refund_id ? row.refund_id !== refundId : underWay) {
        // Another refund took the only one this request gets. Its effect stays as it is, whatever became of it.
        await notMade(
          underWay
            ? "The remedy's refund was not made, because its support request already has another refund."
            : "The remedy's refund was not made, because its support request's refund had already ended.",
        );
        return;
      }
      if (row.refund_id && row.status !== "failed") {
        // The remedy's own refund: told again, or already in front of an operator.
        return;
      }

      const order = await readOrderForSupportRefund(db, refunds, row.order_id);
      if (!order) {
        await db.query(
          `UPDATE payments_support_refund_effects
           SET status = 'failed',
               failure_message = $2,
               updated_at = $3
           WHERE support_request_id = $1`,
          [fact.supportRequestId, "Captured payment was not found when the remedy refund released.", fact.occurredAt],
        );
        await notMade("The remedy's refund was not made, because no captured payment is recorded for it.");
        return;
      }
      const { payment, orderInput } = order;

      const remainingOrderAmount = remainingRefundableOrderAmount(payment, row.order_id, orderInput.total_amount);
      if (compareMoney(remainingOrderAmount, "0.00") <= 0) {
        await db.query(
          `UPDATE payments_support_refund_effects
           SET status = 'skipped',
               failure_message = $2,
               updated_at = $3
           WHERE support_request_id = $1`,
          [
            fact.supportRequestId,
            "Order had no remaining refundable amount when the remedy refund released.",
            fact.occurredAt,
          ],
        );
        await notMade("The remedy's refund was not made, because its order has nothing left to refund.");
        return;
      }
      if (compareMoney(fact.refundAmount, remainingOrderAmount) > 0) {
        // The authorized remedy amount no longer fits the order's remaining
        // refundable balance. Payments cannot re-split seller vs platform liability
        // to fit a smaller refund, so it refuses rather than issue a refund whose
        // carried allocation would not sum to the amount. Surface for review.
        await markRemedyRefundManualReview(db, {
          supportRequestId: fact.supportRequestId,
          failureMessage: "Authorized remedy amount exceeds the order's remaining refundable balance.",
          now: fact.occurredAt,
        });
        await notMade("The remedy's refund was not made, because it is more than its order has left to refund.");
        return;
      }

      const claimed = await claimRemedyRefundRelease(db, {
        supportRequestId: fact.supportRequestId,
        refundId,
        now: fact.occurredAt,
      });
      if (!claimed) {
        // The effect was skipped or waits for an operator.
        await notMade("The remedy's refund was not made, because its support request's refund had already ended.");
        return;
      }

      await issueClaimedRefund(db, refunds, {
        supportRequestId: fact.supportRequestId,
        paymentId: claimed.paymentId,
        refundId: claimed.refundId,
        orderId: claimed.orderId,
        amount: fact.refundAmount,
        reason: `Support ${fact.supportRequestId}: platform-coverage remedy refund released.`,
        causation: {
          remedyId: fact.remedyId,
          coverageId: fact.coverageId,
          allocation: fact.allocation,
          reasonCode: REMEDY_REFUND_RELEASED_REASON_CODE,
          refundTrigger: fact.refundTrigger,
          refundTriggerEvidenceRef: fact.causationId,
          policyVersion: fact.policyVersion,
        },
        context: { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
      });
    },
    "support.support-request.return-delivered": async (event) => {
      const data = event.data as {
        supportRequestId: string;
        deliveredAt: string;
        returnRefundReleaseDueAt: string;
      };

      await db.query(
        `UPDATE payments_support_refund_effects
         SET status = 'return-received',
             return_delivered_at = $2,
             refund_release_due_at = $3,
             updated_at = $2
         WHERE support_request_id = $1
           AND status = 'awaiting-return'`,
        [data.supportRequestId, data.deliveredAt, data.returnRefundReleaseDueAt],
      );
    },
    "support.support-request.return-condition-disputed": async (event) => {
      const data = event.data as {
        supportRequestId: string;
        disputedAt: string;
      };

      await db.query(
        `UPDATE payments_support_refund_effects
         SET status = 'return-condition-disputed',
             return_condition_disputed_at = $2,
             updated_at = $2
         WHERE support_request_id = $1
           AND status = 'return-received'`,
        [data.supportRequestId, data.disputedAt],
      );
    },
    "support.support-request.return-refund-released": async (event) => {
      const data = event.data as { supportRequestId: string; orderId: string; releasedAt: string };
      await refundReturn(db, refunds, event, { ...data, amount: null });
    },
    "support.support-request.return-decided": async (event) => {
      const data = supportReturnDecisionOf(event);
      // The release that is recorded with a full refund makes it.
      if (data.outcome === "full") return;
      if (data.outcome === "none") {
        await db.query(
          `UPDATE payments_support_refund_effects
           SET status = 'declined',
               failure_message = NULL,
               updated_at = $2
           WHERE support_request_id = $1
             AND status IN ('return-received', 'return-condition-disputed')`,
          [data.supportRequestId, data.decidedAt],
        );
        return;
      }
      const cents = data.outcome === "part" ? tryMoneyToCents(String(data.refundAmount ?? "")) : null;
      if (cents === null || cents <= 0n) {
        // Guessing an amount could refund too much, so the refund waits for an operator.
        await db.query(
          `UPDATE payments_support_refund_effects
           SET status = 'manual-review',
               failure_message = $2,
               updated_at = $3
           WHERE support_request_id = $1
             AND status IN ('return-received', 'return-condition-disputed')`,
          [
            data.supportRequestId,
            "Support's decision on the return names no amount that can be refunded.",
            data.decidedAt,
          ],
        );
        return;
      }
      await refundReturn(db, refunds, event, {
        supportRequestId: data.supportRequestId,
        orderId: data.orderId,
        releasedAt: data.decidedAt,
        amount: centsToMoneyAmount(cents),
      });
    },
  };
}

/** How support refund effects decide an event for one support request, on delivery and when a waiting one is taken up. */
export function createPaymentsSupportRefundEffectDecider(
  db: PgQueryable,
  refunds: RefundServices,
  options: Pick<RefundEffectDecider, "retryDelaysMs"> = {},
): RefundEffectDecider {
  const decisions = supportRefundDecisions(db, refunds);
  return {
    ...options,
    kind: "support",
    owner: refunds,
    async decide(_supportRequestId, event) {
      const decide = decisions[event.type];
      if (!decide) throw new Error(`Support refund effects do not decide on ${event.type}.`);
      await decide(event);
    },
  };
}

export function buildPaymentsSupportRefundEffectHandlers(
  db: PgQueryable,
  refunds: RefundServices,
  options: Pick<RefundEffectDecider, "retryDelaysMs"> = {},
): ProjectorHandlerMap {
  const decider = createPaymentsSupportRefundEffectDecider(db, refunds, options);
  const deliver = async (
    event: Omit<RefundEffectDecisionEvent, "type">,
    type: string,
    supportRequestId: string,
    placeholder: Readonly<{ orderId: string; resolutionType: string }> | null = null,
  ) => {
    const askAgain = await deliverRefundEffectEvent(
      db,
      decider,
      {
        kind: "support",
        key: supportRequestId,
        placeholder: placeholder && {
          ...placeholder,
          refundEffectId: createPaymentsSupportRefundEffectId(supportRequestId),
        },
      },
      { ...event, type },
    );
    if (askAgain) throw askAgain;
  };
  const ofRequest = (type: string) => async (event: Omit<RefundEffectDecisionEvent, "type">) =>
    deliver(event, type, supportRequestIdOf(event));

  return {
    ...supportReturnLabelHandlers(db),
    "support.support-request.resolved": async (event) => {
      const data = supportRequestResolvedData(event);
      // A resolution that refunds nothing records no effect, so it never waits and is never kept.
      if (!refundResolutionTypes.has(data.resolution.resolutionType)) return;
      await deliver(event, "support.support-request.resolved", data.supportRequestId, {
        orderId: data.orderId,
        resolutionType: data.resolution.resolutionType,
      });
    },
    "support.support-request.refund-released.v1": async (event) => {
      // A release that is not valid fails here, before it is decided or kept.
      const fact = supportRefundReleasedFact(event);
      await deliver(event, "support.support-request.refund-released.v1", fact.supportRequestId);
    },
    "support.support-request.return-delivered": ofRequest("support.support-request.return-delivered"),
    "support.support-request.return-condition-disputed": ofRequest("support.support-request.return-condition-disputed"),
    "support.support-request.return-refund-released": ofRequest("support.support-request.return-refund-released"),
    "support.support-request.return-decided": ofRequest("support.support-request.return-decided"),
  };
}
