// Operations attention-queue sources — the pure mappers that turn each owning
// slice's read-model rows into shared attention items. They accept structural
// inputs (only the fields they read) so this read model never imports another
// slice; the composition root adapts the concrete rows. Every mapper is a pure
// function of its rows plus the evaluation context, so severity, deadline, and
// summary decisions are unit-testable without a database or the wall clock.

import {
  buildOperationsAttentionItem,
  type OperationsAttentionContext,
  type OperationsAttentionItem,
} from "./attention-queue";
import {
  OPERATIONS_ATTENTION_SOURCES,
  type OperationsAttentionSourceDescriptor,
  type OperationsAttentionSourceId,
} from "./ordering";

// RBAC: the sources an operator may see, given their permissions. A source the
// operator cannot view is omitted from the queue entirely, so a viewer never
// sees work they lack authority to reach.
export function operationsAttentionSourcesForPermissions(
  permissions: readonly string[],
): readonly OperationsAttentionSourceDescriptor[] {
  const granted = new Set(permissions);
  return OPERATIONS_ATTENTION_SOURCES.filter((source) => granted.has(source.requiredPermission));
}

export function canViewOperationsAttentionSource(
  sourceId: OperationsAttentionSourceId,
  permissions: readonly string[],
): boolean {
  const descriptor = OPERATIONS_ATTENTION_SOURCES.find((source) => source.id === sourceId);
  return descriptor !== undefined && permissions.includes(descriptor.requiredPermission);
}

export type ReportedContentAttentionInput = Readonly<{
  target_type: string;
  target_id: string;
  response_open: boolean;
  severity: "critical" | "high" | "standard";
  acknowledge_due_at: string | null;
  disposition_due_at: string | null;
  accountable_role: string;
  policy_code: string | null;
  updated_at: string;
}>;
export function mapReportedContentToItems(
  rows: readonly ReportedContentAttentionInput[],
  context: OperationsAttentionContext,
) {
  return rows
    .filter((row) => row.response_open)
    .flatMap((row) => {
      const dueAt =
        [row.acknowledge_due_at, row.disposition_due_at]
          .filter((due): due is string => isoOrNull(due) !== null)
          .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
      const overdue = dueAt !== null && Date.parse(dueAt) <= Date.parse(context.now);
      if (!overdue && row.severity === "standard" && !row.policy_code) return [];
      return [
        buildOperationsAttentionItem({
          source: "reported-content-response",
          entityId: `${row.target_type}:${row.target_id}`,
          severity: overdue || row.severity === "critical" || row.policy_code ? "critical" : "warning",
          summary: { code: "reportedContent", params: { severity: row.severity, role: row.accountable_role } },
          observedAt: isoOrNull(row.updated_at) ?? context.now,
          dueAt,
        }),
      ];
    });
}

export function reportedContentIncompleteItem(context: OperationsAttentionContext) {
  return buildOperationsAttentionItem({
    source: "reported-content-response",
    entityId: "incomplete",
    severity: "critical",
    summary: { code: "reportedContentIncomplete", params: {} },
    observedAt: context.now,
  });
}

function isoOrNull(value: string | null | undefined): string | null {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;
}

// ---------------------------------------------------------------------------
// Projection poison events — a failed event application stuck for operator
// diagnosis. Critical: the stream cannot advance past it until resolved.
// ---------------------------------------------------------------------------

export type PoisonEventInput = Readonly<{
  projectionKey: string;
  eventId: string;
  eventType: string;
  streamId: string;
  retryCount: number;
  firstSeenAt: string;
}>;

export function mapPoisonEventsToItems(
  events: readonly PoisonEventInput[],
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  return events.map((event) =>
    buildOperationsAttentionItem({
      source: "projection-poison-event",
      entityId: event.eventId,
      severity: "critical",
      summary: {
        code: "poisonEvent",
        params: { eventType: event.eventType, projectionKey: event.projectionKey, retryCount: event.retryCount },
      },
      observedAt: isoOrNull(event.firstSeenAt) ?? context.now,
    }),
  );
}

// ---------------------------------------------------------------------------
// Projection blocked streams — a stream deferring events until a retry or
// rebuild lets that projection continue it. Warning: throughput is degraded but
// not corrupted.
// ---------------------------------------------------------------------------

export type BlockedStreamInput = Readonly<{
  projectionKey: string;
  streamId: string;
  deferredEventCount: number;
}>;

export function mapBlockedStreamsToItems(
  streams: readonly BlockedStreamInput[],
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  return streams.map((stream) =>
    buildOperationsAttentionItem({
      source: "projection-blocked-stream",
      entityId: `${stream.projectionKey}:${stream.streamId}`,
      severity: "warning",
      summary: {
        code: "blockedStream",
        params: { projectionKey: stream.projectionKey, deferredEventCount: stream.deferredEventCount },
      },
      // A blocked stream carries no first-blocked timestamp in the read model;
      // it is currently blocked, so the evaluation instant is its age anchor.
      observedAt: context.now,
    }),
  );
}

// ---------------------------------------------------------------------------
// Stalled / failed wake jobs — the wake store's intent tallies. Each non-zero
// tally becomes one summarizing item carrying its count.
// ---------------------------------------------------------------------------

export type WakeStoreInput = Readonly<{
  failedCount: number;
  staleClaimCount: number;
  expiredCount: number;
  oldestQueuedAt: string | null;
  oldestClaimedAt: string | null;
  generatedAt: string;
}>;

export function mapWakeStoreToItems(
  store: WakeStoreInput,
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  const observedAt =
    isoOrNull(store.oldestClaimedAt) ?? isoOrNull(store.oldestQueuedAt) ?? isoOrNull(store.generatedAt) ?? context.now;
  const items: OperationsAttentionItem[] = [];

  if (store.failedCount > 0) {
    items.push(
      buildOperationsAttentionItem({
        source: "wake-stalled-job",
        entityId: "failed-intents",
        severity: "critical",
        summary: { code: "wakeFailed", params: { count: store.failedCount } },
        observedAt,
        count: store.failedCount,
      }),
    );
  }

  if (store.staleClaimCount > 0) {
    items.push(
      buildOperationsAttentionItem({
        source: "wake-stalled-job",
        entityId: "stale-claims",
        severity: "warning",
        summary: { code: "wakeStaleClaims", params: { count: store.staleClaimCount } },
        observedAt,
        count: store.staleClaimCount,
      }),
    );
  }

  if (store.expiredCount > 0) {
    items.push(
      buildOperationsAttentionItem({
        source: "wake-stalled-job",
        entityId: "expired-intents",
        severity: "warning",
        summary: { code: "wakeExpired", params: { count: store.expiredCount } },
        observedAt,
        count: store.expiredCount,
      }),
    );
  }

  return items;
}

// ---------------------------------------------------------------------------
// Support requests — the operator support queue ordered by its own deadlines.
// A request whose earliest deadline has passed is critical; one still within
// its window (or held open with no clock) is a warning.
// ---------------------------------------------------------------------------

export type SupportRequestInput = Readonly<{
  support_request_id: string;
  display_reference: string;
  seller_response_due_at: string | null;
  support_review_due_at: string | null;
  seller_condition_attestation_due_at: string | null;
  updated_at: string;
  case_presentation?: string;
}>;

function earliestDeadline(request: SupportRequestInput): string | null {
  const candidates = [
    isoOrNull(request.seller_response_due_at),
    isoOrNull(request.support_review_due_at),
    isoOrNull(request.seller_condition_attestation_due_at),
  ].filter((value): value is string => value !== null);
  if (candidates.length === 0) {
    return null;
  }
  return candidates.reduce((earliest, candidate) =>
    Date.parse(candidate) < Date.parse(earliest) ? candidate : earliest,
  );
}

export function mapSupportRequestsToItems(
  requests: readonly SupportRequestInput[],
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  const nowMs = Date.parse(context.now);
  return requests.map((request) => {
    const dueAt = earliestDeadline(request);
    const overdue = (dueAt !== null && Date.parse(dueAt) <= nowMs) || request.case_presentation === "action-required";
    return buildOperationsAttentionItem({
      source: "support-request-deadline",
      entityId: request.support_request_id,
      severity: overdue ? "critical" : "warning",
      summary: { code: "supportRequest", params: { reference: request.display_reference } },
      observedAt: isoOrNull(request.updated_at) ?? context.now,
      dueAt,
    });
  });
}

// ---------------------------------------------------------------------------
// Orders past their payment deadline — still unpaid, with their stock reserved,
// because the payment is unsettled or could not be checked. A warning at first,
// critical once a day has passed.
// ---------------------------------------------------------------------------

export type OrderPastPaymentDeadlineInput = Readonly<{
  order_id: string;
  display_reference: string;
  payment_deadline_at: string;
}>;

const ORDER_PAYMENT_CRITICAL_AFTER_MS = 24 * 60 * 60 * 1000;

export function mapOrdersPastPaymentDeadlineToItems(
  orders: readonly OrderPastPaymentDeadlineInput[],
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  return orders.map((order) => {
    const dueAt = isoOrNull(order.payment_deadline_at);
    const heldForMs = dueAt === null ? 0 : Date.parse(context.now) - Date.parse(dueAt);
    return buildOperationsAttentionItem({
      source: "order-payment-overdue",
      entityId: order.order_id,
      severity: heldForMs >= ORDER_PAYMENT_CRITICAL_AFTER_MS ? "critical" : "warning",
      summary: { code: "orderPaymentOverdue", params: { reference: order.display_reference || order.order_id } },
      observedAt: dueAt ?? context.now,
      dueAt,
    });
  });
}

// ---------------------------------------------------------------------------
// Unshipped orders whose payment was lost in a dispute. Their seller can't ship
// them and their stock stays reserved until somebody decides. A warning at
// first, critical once a day has passed.
// ---------------------------------------------------------------------------

export type OrderHeldAfterLostDisputeInput = Readonly<{
  order_id: string;
  display_reference: string;
  dispute_lost_at: string;
}>;

const ORDER_DISPUTE_LOST_CRITICAL_AFTER_MS = 24 * 60 * 60 * 1000;

export function mapOrdersHeldAfterLostDisputeToItems(
  orders: readonly OrderHeldAfterLostDisputeInput[],
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  return orders.map((order) => {
    const lostAt = isoOrNull(order.dispute_lost_at);
    const heldForMs = lostAt === null ? 0 : Date.parse(context.now) - Date.parse(lostAt);
    return buildOperationsAttentionItem({
      source: "order-dispute-lost",
      entityId: order.order_id,
      severity: heldForMs >= ORDER_DISPUTE_LOST_CRITICAL_AFTER_MS ? "critical" : "warning",
      summary: { code: "orderDisputeLost", params: { reference: order.display_reference || order.order_id } },
      observedAt: lostAt ?? context.now,
      dueAt: null,
    });
  });
}

// ---------------------------------------------------------------------------
// Payment fraud signals — a processor's early fraud warning, or a fraud review
// it opened or closed. A warning is critical for its first three days, while a
// shipment may still be stopped.
// ---------------------------------------------------------------------------

export type PaymentFraudSignalInput =
  | Readonly<{
      event_id: string;
      kind: "warning" | "review-opened" | "review-closed";
      payment_id: string;
      order_ids: readonly string[];
      received_at: string;
    }>
  | Readonly<{ event_id: string; kind: "unreadable"; received_at: string | null }>;

const FRAUD_WARNING_CRITICAL_FOR_MS = 3 * 24 * 60 * 60 * 1000;
const FRAUD_SIGNAL_CODES = {
  warning: "fraudWarning",
  "review-opened": "fraudReviewOpened",
  "review-closed": "fraudReviewClosed",
} as const;

export function mapPaymentFraudSignalsToItems(
  signals: readonly PaymentFraudSignalInput[],
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  return signals.map((signal) => {
    const observedAt = isoOrNull(signal.received_at) ?? context.now;
    const recent = Date.parse(context.now) - Date.parse(observedAt) < FRAUD_WARNING_CRITICAL_FOR_MS;
    if (signal.kind === "unreadable") {
      // It may be a warning, so it is as urgent as one.
      return buildOperationsAttentionItem({
        source: "payment-fraud-signal",
        entityId: `:${signal.event_id}`,
        severity: recent ? "critical" : "warning",
        summary: { code: "fraudSignalUnreadable", params: { event: signal.event_id } },
        observedAt,
      });
    }
    const orders = signal.order_ids.join(", ") || "none";
    return buildOperationsAttentionItem({
      source: "payment-fraud-signal",
      entityId: `${signal.order_ids[0] ?? ""}:${signal.event_id}`,
      severity: signal.kind === "review-closed" ? "info" : signal.kind === "warning" && recent ? "critical" : "warning",
      summary: { code: FRAUD_SIGNAL_CODES[signal.kind], params: { payment: signal.payment_id, orders } },
      observedAt,
    });
  });
}

/** Says that the read stopped at its bound, so older signals are missing from the queue. */
export function paymentFraudSignalsIncompleteItem(context: OperationsAttentionContext) {
  return buildOperationsAttentionItem({
    source: "payment-fraud-signal",
    entityId: ":incomplete",
    severity: "warning",
    summary: { code: "fraudSignalsIncomplete", params: {} },
    observedAt: context.now,
  });
}

// ---------------------------------------------------------------------------
// Unreviewed platform feedback — submissions still awaiting operator review.
// Informational: worth reading, never blocking.
// ---------------------------------------------------------------------------

export type PlatformFeedbackInput = Readonly<{
  feedback_id: string;
  topic: string;
  submitted_at: string;
}>;

export function mapPlatformFeedbackToItems(
  feedback: readonly PlatformFeedbackInput[],
  context: OperationsAttentionContext,
): readonly OperationsAttentionItem[] {
  return feedback.map((entry) =>
    buildOperationsAttentionItem({
      source: "platform-feedback-unreviewed",
      entityId: entry.feedback_id,
      severity: "info",
      summary: { code: "feedbackUnreviewed", params: { topic: entry.topic } },
      observedAt: isoOrNull(entry.submitted_at) ?? context.now,
    }),
  );
}
