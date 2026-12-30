import { describe, expect, it } from "vitest";
import { aggregateOperationsAttentionQueue, type OperationsAttentionContext } from "./attention-queue";
import {
  canViewOperationsAttentionSource,
  mapBlockedStreamsToItems,
  mapOrdersHeldAfterLostDisputeToItems,
  mapOrdersPastPaymentDeadlineToItems,
  mapPaymentFraudSignalsToItems,
  mapPlatformFeedbackToItems,
  mapPoisonEventsToItems,
  mapSupportRequestsToItems,
  mapWakeStoreToItems,
  operationsAttentionSourcesForPermissions,
} from "./sources";

const CONTEXT: OperationsAttentionContext = { now: "2026-07-14T12:00:00.000Z" };

describe("mapPoisonEventsToItems", () => {
  it("maps a poison event to a critical, undated item anchored to first-seen", () => {
    const [item] = mapPoisonEventsToItems(
      [
        {
          projectionKey: "ordering.orders",
          eventId: "evt-9",
          eventType: "order.placed",
          streamId: "order-1",
          retryCount: 3,
          firstSeenAt: "2026-07-14T06:00:00.000Z",
        },
      ],
      CONTEXT,
    );
    expect(item?.severity).toBe("critical");
    expect(item?.dueAt).toBeNull();
    expect(item?.observedAt).toBe("2026-07-14T06:00:00.000Z");
    expect(item?.deepLink.href).toBe("/platform/projections?tab=blocked");
  });
});

describe("mapBlockedStreamsToItems", () => {
  it("maps a blocked stream to a warning item keyed by projection and stream", () => {
    const [item] = mapBlockedStreamsToItems(
      [{ projectionKey: "catalog.items", streamId: "stream-2", deferredEventCount: 12 }],
      CONTEXT,
    );
    expect(item?.severity).toBe("warning");
    expect(item?.id).toBe("projection-blocked-stream:catalog.items:stream-2");
    expect(item?.observedAt).toBe(CONTEXT.now);
  });
});

describe("mapWakeStoreToItems", () => {
  it("emits one item per non-zero tally with its count, failed as critical", () => {
    const items = mapWakeStoreToItems(
      {
        failedCount: 2,
        staleClaimCount: 1,
        expiredCount: 0,
        oldestQueuedAt: "2026-07-14T05:00:00.000Z",
        oldestClaimedAt: null,
        generatedAt: "2026-07-14T12:00:00.000Z",
      },
      CONTEXT,
    );
    expect(items.map((item) => item.id)).toEqual(["wake-stalled-job:failed-intents", "wake-stalled-job:stale-claims"]);
    expect(items[0]?.severity).toBe("critical");
    expect(items[0]?.count).toBe(2);
    expect(items[1]?.severity).toBe("warning");
  });

  it("emits nothing when every tally is zero", () => {
    const items = mapWakeStoreToItems(
      {
        failedCount: 0,
        staleClaimCount: 0,
        expiredCount: 0,
        oldestQueuedAt: null,
        oldestClaimedAt: null,
        generatedAt: CONTEXT.now,
      },
      CONTEXT,
    );
    expect(items).toHaveLength(0);
  });
});

describe("mapSupportRequestsToItems", () => {
  it("marks a request past its earliest deadline as critical and carries that deadline", () => {
    const [item] = mapSupportRequestsToItems(
      [
        {
          support_request_id: "req-7",
          display_reference: "CASE-7",
          seller_response_due_at: "2026-07-14T09:00:00.000Z",
          support_review_due_at: "2026-07-15T00:00:00.000Z",
          seller_condition_attestation_due_at: null,
          updated_at: "2026-07-13T00:00:00.000Z",
        },
      ],
      CONTEXT,
    );
    expect(item?.severity).toBe("critical");
    expect(item?.dueAt).toBe("2026-07-14T09:00:00.000Z");
    expect(item?.deepLink.href).toBe("/support/requests?requestId=req-7");
  });

  it("marks a request still within its window as a warning", () => {
    const [item] = mapSupportRequestsToItems(
      [
        {
          support_request_id: "req-8",
          display_reference: "CASE-8",
          seller_response_due_at: "2026-07-14T18:00:00.000Z",
          support_review_due_at: null,
          seller_condition_attestation_due_at: null,
          updated_at: "2026-07-14T00:00:00.000Z",
        },
      ],
      CONTEXT,
    );
    expect(item?.severity).toBe("warning");
    expect(item?.dueAt).toBe("2026-07-14T18:00:00.000Z");
  });

  it("escalates an action-required case even without a passed deadline", () => {
    const [item] = mapSupportRequestsToItems(
      [
        {
          support_request_id: "req-9",
          display_reference: "CASE-9",
          seller_response_due_at: null,
          support_review_due_at: null,
          seller_condition_attestation_due_at: null,
          updated_at: "2026-07-14T00:00:00.000Z",
          case_presentation: "action-required",
        },
      ],
      CONTEXT,
    );
    expect(item?.severity).toBe("critical");
    expect(item?.dueAt).toBeNull();
  });
});

describe("mapOrdersPastPaymentDeadlineToItems", () => {
  it("names each held order with its deadline and becomes critical after a day", () => {
    const items = mapOrdersPastPaymentDeadlineToItems(
      [
        { order_id: "ord_1", display_reference: "ORD-A1", payment_deadline_at: "2026-07-13T12:00:00.001Z" },
        { order_id: "ord_2", display_reference: "ORD-B2", payment_deadline_at: "2026-07-13T12:00:00.000Z" },
      ],
      CONTEXT,
    );
    expect(items).toEqual([
      expect.objectContaining({
        id: "order-payment-overdue:ord_1",
        severity: "warning",
        summary: { code: "orderPaymentOverdue", params: { reference: "ORD-A1" } },
        dueAt: "2026-07-13T12:00:00.001Z",
        observedAt: "2026-07-13T12:00:00.001Z",
        deepLink: { surface: "support-reference-lookup", href: "/support/reference-lookup?reference=ord_1" },
      }),
      expect.objectContaining({ id: "order-payment-overdue:ord_2", severity: "critical" }),
    ]);
  });
});

describe("mapOrdersHeldAfterLostDisputeToItems", () => {
  it("names each order with the time its payment was lost and becomes critical after a day", () => {
    const items = mapOrdersHeldAfterLostDisputeToItems(
      [
        { order_id: "ord_1", display_reference: "ORD-A1", dispute_lost_at: "2026-07-13T12:00:00.001Z" },
        { order_id: "ord_2", display_reference: "ORD-B2", dispute_lost_at: "2026-07-13T12:00:00.000Z" },
      ],
      CONTEXT,
    );
    expect(items).toEqual([
      expect.objectContaining({
        id: "order-dispute-lost:ord_1",
        severity: "warning",
        summary: { code: "orderDisputeLost", params: { reference: "ORD-A1" } },
        dueAt: null,
        observedAt: "2026-07-13T12:00:00.001Z",
        deepLink: { surface: "support-reference-lookup", href: "/support/reference-lookup?reference=ord_1" },
      }),
      expect.objectContaining({ id: "order-dispute-lost:ord_2", severity: "critical" }),
    ]);
  });
});

describe("mapPaymentFraudSignalsToItems", () => {
  const signal = {
    event_id: "evt_1",
    kind: "warning",
    payment_id: "pay_1",
    order_ids: ["ord_1", "ord_2"],
    received_at: "2026-07-13T12:00:00.000Z",
  } as const;

  it("names the payment and its orders and opens the first order", () => {
    expect(mapPaymentFraudSignalsToItems([signal], CONTEXT)).toEqual([
      expect.objectContaining({
        id: "payment-fraud-signal:ord_1:evt_1",
        severity: "critical",
        summary: { code: "fraudWarning", params: { payment: "pay_1", orders: "ord_1, ord_2" } },
        observedAt: "2026-07-13T12:00:00.000Z",
        dueAt: null,
        deepLink: { surface: "support-reference-lookup", href: "/support/reference-lookup?reference=ord_1" },
      }),
    ]);
  });

  it("makes a warning less urgent after three days, and says which part of a review it is", () => {
    const items = mapPaymentFraudSignalsToItems(
      [
        { ...signal, received_at: "2026-07-11T12:00:00.001Z" },
        { ...signal, received_at: "2026-07-11T12:00:00.000Z" },
        { ...signal, kind: "review-opened" },
        { ...signal, kind: "review-closed" },
      ],
      CONTEXT,
    );
    expect(items.map(({ severity, summary }) => [severity, summary.code])).toEqual([
      ["critical", "fraudWarning"],
      ["warning", "fraudWarning"],
      ["warning", "fraudReviewOpened"],
      ["info", "fraudReviewClosed"],
    ]);
  });

  it("shows a signal that could not be read by its event reference", () => {
    const items = mapPaymentFraudSignalsToItems(
      [{ event_id: "evt_bad", kind: "unreadable", received_at: null }, signal],
      CONTEXT,
    );
    expect(items).toEqual([
      expect.objectContaining({
        id: "payment-fraud-signal::evt_bad",
        severity: "critical",
        summary: { code: "fraudSignalUnreadable", params: { event: "evt_bad" } },
        observedAt: CONTEXT.now,
        deepLink: { surface: "support-reference-lookup", href: "/support/reference-lookup" },
      }),
      expect.objectContaining({ id: "payment-fraud-signal:ord_1:evt_1" }),
    ]);
  });

  it("opens the lookup page when a payment names no order", () => {
    const [item] = mapPaymentFraudSignalsToItems([{ ...signal, order_ids: [] }], CONTEXT);
    expect(item?.deepLink.href).toBe("/support/reference-lookup");
  });
});

describe("mapPlatformFeedbackToItems", () => {
  it("maps unreviewed feedback to an informational item deep-linking to its detail", () => {
    const [item] = mapPlatformFeedbackToItems(
      [{ feedback_id: "fb-3", topic: "checkout", submitted_at: "2026-07-14T10:00:00.000Z" }],
      CONTEXT,
    );
    expect(item?.severity).toBe("info");
    expect(item?.deepLink.href).toBe("/support/platform-feedback/fb-3");
  });
});

describe("operator RBAC", () => {
  it("includes only the sources the operator's permissions cover", () => {
    const sources = operationsAttentionSourcesForPermissions(["projection-operations.view"]);
    expect(sources.map((source) => source.id).sort()).toEqual([
      "projection-blocked-stream",
      "projection-poison-event",
      "wake-stalled-job",
    ]);
    expect(canViewOperationsAttentionSource("support-request-deadline", ["projection-operations.view"])).toBe(false);
    expect(canViewOperationsAttentionSource("support-request-deadline", ["support.view", "support.manage"])).toBe(
      false,
    );
    expect(canViewOperationsAttentionSource("support-request-deadline", ["support.platform.manage"])).toBe(true);
  });

  it("grants every source to an operator holding all the required permissions", () => {
    const all = operationsAttentionSourcesForPermissions([
      "projection-operations.view",
      "support.platform.manage",
      "platform-feedback.view",
    ]);
    expect(all).toHaveLength(7);
  });
});

describe("the review scenario end to end", () => {
  it("orders one poison event, one blocked stream, and one support request due today", async () => {
    const queue = await aggregateOperationsAttentionQueue(
      [
        {
          id: "projection-poison-event",
          load: async (context) => ({
            items: mapPoisonEventsToItems(
              [
                {
                  projectionKey: "ordering.orders",
                  eventId: "evt-1",
                  eventType: "order.placed",
                  streamId: "order-1",
                  retryCount: 1,
                  firstSeenAt: "2026-07-14T06:00:00.000Z",
                },
              ],
              context,
            ),
            total: "unknown",
          }),
        },
        {
          id: "projection-blocked-stream",
          load: async (context) => ({
            items: mapBlockedStreamsToItems(
              [{ projectionKey: "catalog.items", streamId: "s-1", deferredEventCount: 4 }],
              context,
            ),
            total: "unknown",
          }),
        },
        {
          id: "support-request-deadline",
          load: async (context) => ({
            items: mapSupportRequestsToItems(
              [
                {
                  support_request_id: "req-1",
                  display_reference: "CASE-1",
                  seller_response_due_at: "2026-07-14T09:00:00.000Z",
                  support_review_due_at: null,
                  seller_condition_attestation_due_at: null,
                  updated_at: "2026-07-13T00:00:00.000Z",
                },
              ],
              context,
            ),
            total: 1,
          }),
        },
      ],
      CONTEXT,
    );

    expect(queue.items.map((item) => item.source)).toEqual([
      "support-request-deadline",
      "projection-poison-event",
      "projection-blocked-stream",
    ]);
    expect(queue.degraded).toBe(false);
    // Every item reaches its fix in one click.
    expect(queue.items.every((item) => item.deepLink.href.length > 0)).toBe(true);
  });
});
