import { Hono } from "hono";
import type { PlatformOperationsApiEnv } from "../../../api";
import {
  aggregateOperationsAttentionQueue,
  OperationsAttentionSourceUnavailable,
  type OperationsAttentionContext,
  type OperationsAttentionItem,
  type OperationsAttentionSource,
  type OperationsAttentionSourceResult,
} from "../read-model/attention-queue";
import {
  canViewOperationsAttentionSource,
  mapBlockedStreamsToItems,
  mapOrdersHeldAfterLostDisputeToItems,
  mapOrdersPastPaymentDeadlineToItems,
  mapPaymentFraudSignalsToItems,
  paymentFraudSignalsIncompleteItem,
  mapPlatformFeedbackToItems,
  mapPoisonEventsToItems,
  mapSupportRequestsToItems,
  mapWakeStoreToItems,
  mapReportedContentToItems,
  reportedContentIncompleteItem,
  type BlockedStreamInput,
  type PoisonEventInput,
  type WakeStoreInput,
} from "../read-model/sources";
import { OPERATIONS_ATTENTION_SOURCES, type OperationsAttentionSourceId } from "../read-model/ordering";
import type { ProjectionOperationsSnapshot } from "../../projection-operations/read-model/contracts";
import type { WakeStoreStatus } from "../../projection-operations/read-model/wake-status-contracts";
import type { PlatformOperationsServices } from "../../../support/runtime-support/services";

type OperationsAttentionServices = Pick<
  PlatformOperationsServices,
  | "supportRequests"
  | "platformFeedback"
  | "reportedContent"
  | "operationsAttentionRuntimeReads"
  | "listOrdersPastPaymentDeadline"
  | "listOrdersHeldAfterLostDispute"
  | "listPaymentFraudSignals"
>;

const QUEUE_READ_LIMIT = 100;
// Ordering checks overdue orders every minute and settles most of them within a few passes.
const ORDER_PAYMENT_SETTLING_MS = 15 * 60 * 1000;
// Ordering cancels an order whose whole payment was lost within a few five-minute passes. What is left needs a person.
const LOST_DISPUTE_SETTLING_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// Nothing resolves a fraud warning or a closed review here, so each leaves the queue after two weeks. An open
// review stays until it closes; one still open after ninety days most likely closed without a word.
const FRAUD_SIGNAL_MS = 14 * DAY_MS;
const OPEN_FRAUD_REVIEW_MS = 90 * DAY_MS;
const FRAUD_SIGNALS_PER_KIND = 200;

function collectPoisonEvents(
  snapshot: Readonly<{ blockedProjections: ProjectionOperationsSnapshot["blockedProjections"] }>,
): readonly PoisonEventInput[] {
  return snapshot.blockedProjections.flatMap((projection) =>
    projection.poisonEvents.map((event) => ({
      projectionKey: projection.projectionKey,
      eventId: event.eventId,
      eventType: event.eventType,
      streamId: event.streamId,
      retryCount: event.retryCount,
      firstSeenAt: event.firstSeenAt,
    })),
  );
}

function collectBlockedStreams(
  snapshot: Readonly<{ blockedProjections: ProjectionOperationsSnapshot["blockedProjections"] }>,
): readonly BlockedStreamInput[] {
  return snapshot.blockedProjections.flatMap((projection) =>
    projection.blockedStreams.map((stream) => ({
      projectionKey: projection.projectionKey,
      streamId: stream.streamId,
      deferredEventCount: stream.deferredEventCount,
    })),
  );
}

function toWakeStoreInput(
  snapshot: Readonly<{
    generatedAt: string;
    wakeStore: {
      intentSummary: Pick<
        WakeStoreInput,
        "failedCount" | "staleClaimCount" | "expiredCount" | "oldestQueuedAt" | "oldestClaimedAt"
      >;
    };
  }>,
): WakeStoreInput {
  const summary = snapshot.wakeStore.intentSummary;
  return {
    failedCount: summary.failedCount,
    staleClaimCount: summary.staleClaimCount,
    expiredCount: summary.expiredCount,
    oldestQueuedAt: summary.oldestQueuedAt,
    oldestClaimedAt: summary.oldestClaimedAt,
    generatedAt: snapshot.generatedAt,
  };
}

function authoritativeTotal(total: number, itemCount: number): number | "unknown" {
  return Number.isInteger(total) && total >= 0 && total <= itemCount ? total : "unknown";
}

function loaded(items: readonly OperationsAttentionItem[], total: number | "unknown"): OperationsAttentionSourceResult {
  return { items, total };
}

function notMounted(): never {
  throw new OperationsAttentionSourceUnavailable("not-mounted");
}

function logFailure(source: OperationsAttentionSourceId, error: unknown) {
  console.warn("[platform-operations] a source of the operations attention queue could not be read", {
    type: "operations_attention.source_unavailable",
    source,
    error: error instanceof Error ? error.message : String(error),
  });
}

function sourceFor(
  id: OperationsAttentionSourceId,
  services: OperationsAttentionServices,
  blockedProjections: () => Promise<ProjectionOperationsSnapshot["blockedProjections"]>,
  wakeStatus: () => Promise<{ generatedAt: string; wakeStore: WakeStoreStatus } | null>,
): OperationsAttentionSource {
  switch (id) {
    case "reported-content-response":
      return {
        id,
        load: async (context) => {
          try {
            const result = await services.reportedContent.listReportedContentQueue({
              attentionOnly: true,
              limit: 200,
              offset: 0,
            });
            const items = mapReportedContentToItems(result.items, context);
            if (!Number.isInteger(result.total) || result.total > result.items.length || result.total < items.length)
              return loaded([...items, reportedContentIncompleteItem(context)], "unknown");
            return loaded(items, result.total);
          } catch (error) {
            // Never expose the database exception or reporter evidence as a source reason.
            logFailure(id, error);
            return loaded([reportedContentIncompleteItem(context)], "unknown");
          }
        },
      };
    case "projection-poison-event":
      return {
        id,
        load: async (context) =>
          loaded(
            mapPoisonEventsToItems(collectPoisonEvents({ blockedProjections: await blockedProjections() }), context),
            "unknown",
          ),
      };
    case "projection-blocked-stream":
      return {
        id,
        load: async (context) =>
          loaded(
            mapBlockedStreamsToItems(
              collectBlockedStreams({ blockedProjections: await blockedProjections() }),
              context,
            ),
            "unknown",
          ),
      };
    case "wake-stalled-job":
      return {
        id,
        load: async (context) => {
          const snapshot = await wakeStatus();
          if (snapshot === null) {
            throw new OperationsAttentionSourceUnavailable("wake status unavailable");
          }
          if (!snapshot.wakeStore.available) {
            return loaded([], "unknown");
          }
          return loaded(mapWakeStoreToItems(toWakeStoreInput(snapshot), context), "unknown");
        },
      };
    case "support-request-deadline":
      return {
        id,
        load: async (context) => {
          const result = await services.supportRequests.listSupportOperationsQueue({
            now: context.now,
            limit: QUEUE_READ_LIMIT,
            offset: 0,
          });
          return loaded(
            mapSupportRequestsToItems(result.items, context),
            authoritativeTotal(result.total, result.items.length),
          );
        },
      };
    case "order-payment-overdue":
      return {
        id,
        load: async (context) => {
          if (!services.listOrdersPastPaymentDeadline) return notMounted();
          const result = await services.listOrdersPastPaymentDeadline({
            deadlineBefore: new Date(Date.parse(context.now) - ORDER_PAYMENT_SETTLING_MS).toISOString(),
            limit: QUEUE_READ_LIMIT,
          });
          return loaded(mapOrdersPastPaymentDeadlineToItems(result.items, context), result.total);
        },
      };
    case "order-dispute-lost":
      return {
        id,
        load: async (context) => {
          if (!services.listOrdersHeldAfterLostDispute) return notMounted();
          const result = await services.listOrdersHeldAfterLostDispute({
            lostBefore: new Date(Date.parse(context.now) - LOST_DISPUTE_SETTLING_MS).toISOString(),
            limit: QUEUE_READ_LIMIT,
          });
          return loaded(mapOrdersHeldAfterLostDisputeToItems(result.items, context), result.total);
        },
      };
    case "payment-fraud-signal":
      return {
        id,
        load: async (context) => {
          if (!services.listPaymentFraudSignals) return notMounted();
          const now = Date.parse(context.now);
          const result = await services.listPaymentFraudSignals({
            receivedAfter: new Date(now - FRAUD_SIGNAL_MS).toISOString(),
            openReviewAfter: new Date(now - OPEN_FRAUD_REVIEW_MS).toISOString(),
            perKind: FRAUD_SIGNALS_PER_KIND,
          });
          const items = mapPaymentFraudSignalsToItems(result.items, context);
          return result.complete
            ? loaded(items, items.length)
            : loaded([...items, paymentFraudSignalsIncompleteItem(context)], "unknown");
        },
      };
    case "platform-feedback-unreviewed":
      return {
        id,
        load: async (context) => {
          const result = await services.platformFeedback.listPlatformFeedback({
            status: "new",
            limit: QUEUE_READ_LIMIT,
            offset: 0,
          });
          return loaded(
            mapPlatformFeedbackToItems(result.items, context),
            authoritativeTotal(result.total, result.items.length),
          );
        },
      };
  }
}

export function createOperationsAttentionRoutes(services: OperationsAttentionServices) {
  const app = new Hono<PlatformOperationsApiEnv>();

  app.get("/", async (c) => {
    const actor = c.get("actor");
    if (!actor) {
      return c.json({ error: { code: "authentication_required" } }, 401);
    }

    const now = new Date().toISOString();
    const runtimeReads = services.operationsAttentionRuntimeReads;
    let blockedProjectionsPromise: Promise<ProjectionOperationsSnapshot["blockedProjections"]> | null = null;
    let wakeStatusPromise: Promise<{ generatedAt: string; wakeStore: WakeStoreStatus } | null> | null = null;
    const blockedProjections = () => {
      if (!runtimeReads) return notMounted();
      blockedProjectionsPromise ??= runtimeReads.loadBlockedProjections();
      return blockedProjectionsPromise;
    };
    const wakeStatus = (): Promise<{ generatedAt: string; wakeStore: WakeStoreStatus } | null> => {
      if (!runtimeReads) return notMounted();
      wakeStatusPromise ??= runtimeReads.loadWakeStatus();
      return wakeStatusPromise;
    };

    const sources = OPERATIONS_ATTENTION_SOURCES.filter(
      ({ id }) =>
        canViewOperationsAttentionSource(id, actor.permissions) &&
        // A host without Ordering has no orders to list, and one without Payments no fraud signals.
        (id !== "order-payment-overdue" || services.listOrdersPastPaymentDeadline !== undefined) &&
        (id !== "order-dispute-lost" || services.listOrdersHeldAfterLostDispute !== undefined) &&
        (id !== "payment-fraud-signal" || services.listPaymentFraudSignals !== undefined),
    ).map(({ id }) => sourceFor(id, services, blockedProjections, wakeStatus));
    const queue = await aggregateOperationsAttentionQueue(
      sources,
      { now } satisfies OperationsAttentionContext,
      logFailure,
    );
    return c.json(queue);
  });

  return app;
}
