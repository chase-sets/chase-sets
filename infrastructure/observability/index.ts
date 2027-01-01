import { mkdirSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  SpanKind,
  SpanStatusCode,
  context,
  createContextKey,
  metrics,
  propagation,
  trace,
  type Attributes,
  type Counter,
  type Histogram,
  type Gauge,
  type UpDownCounter,
} from "@opentelemetry/api";
import type { EventStoreContext } from "@chase-sets/event-core/storage";

export type ObservabilityConfig = Readonly<{
  enabled: boolean;
  serviceName: string;
  serviceVersion?: string;
  deploymentEnvironment: string;
  otlpEndpoint?: string;
  otlpHeaders: Readonly<Record<string, string>>;
  tracesSampler: string;
  tracesSamplerArg?: string;
  logFilePath?: string;
  logLevel: LogLevel;
  logExportMaxInFlight: number;
  logExportQueueSize: number;
  /** How long `shutdown` may take to deliver what is still held. */
  shutdownTimeoutMs?: number;
  resourceAttributes: Readonly<Record<string, string>>;
}>;

export type LogLevel = "debug" | "info" | "warn" | "error";

export type Logger = Readonly<{
  debug: (message: string, fields?: LogFields) => void;
  info: (message: string, fields?: LogFields) => void;
  warn: (message: string, fields?: LogFields) => void;
  error: (message: string, fields?: LogFields) => void;
}>;

export type LogFields = Readonly<Record<string, unknown>>;

export type DiscoverySearchRetrievalFailureSignal = Readonly<{
  correlationId?: string | null;
  error: unknown;
}>;

export type ObservabilityRuntime = Readonly<{
  config: ObservabilityConfig;
  logger: Logger;
  shutdown: () => Promise<void>;
}>;

const DEFAULT_SERVICE_NAME = "platform-api";
const DEFAULT_ENVIRONMENT = "local";
const DEFAULT_OTLP_ENDPOINT = "http://localhost:4318";
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SENSITIVE_FIELD_RE = /(authorization|cookie|token|secret|password|email|address|card|key|apiKey)/i;
const LEVEL_PRIORITY = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
} satisfies Record<LogLevel, number>;
const DEFAULT_LOG_EXPORT_MAX_IN_FLIGHT = 4;
const DEFAULT_LOG_EXPORT_QUEUE_SIZE = 100;
const MAX_LOG_EXPORT_MAX_IN_FLIGHT = 16;
const MAX_LOG_EXPORT_QUEUE_SIZE = 1_000;
const LOG_EXPORT_INTERVAL_MS = 1_000;
const LOG_EXPORT_TIMEOUT_MS = 1_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_LOG_FIELD_DEPTH = 16;
/** Twice the default number of topics a stream may have: counts that streams really have stay as they are. */
const MAX_COUNT_LABEL = 32;
const TRACE_ID_RE = /^(?!0{32})[0-9a-f]{32}$/;
const DISCOVERY_SEARCH_ERROR_CLASSES = new Set([
  "AbortError",
  "AggregateError",
  "DatabaseError",
  "Error",
  "PostgresError",
  "RangeError",
  "TypeError",
]);

const OBSERVABILITY_SCOPE_NAME = "@chase-sets/observability";
const tracer = trace.getTracer(OBSERVABILITY_SCOPE_NAME);
const originOnlyFetchContextKey = createContextKey("chase-sets.origin-only-fetch");
const logExportDroppedCounter = lazyCounter("chase_sets_observability_log_export_dropped_total");
const requestCounter = lazyCounter("chase_sets_http_server_requests_total");
const requestDuration = lazyHistogram("chase_sets_http_server_request_duration_ms", {
  unit: "ms",
});
const discoverySearchQueryCounter = lazyCounter("chase_sets_discovery_search_queries_total");
const discoverySearchQueryDuration = lazyHistogram("chase_sets_discovery_search_query_duration_ms", {
  unit: "ms",
});
const discoveryQueryEmbeddingWaiterDuration = lazyHistogram("chase_sets_discovery_query_embedding_waiter_duration_ms", {
  unit: "ms",
});
const discoveryQueryEmbeddingLoadDuration = lazyHistogram("chase_sets_discovery_query_embedding_load_duration_ms", {
  unit: "ms",
});
const eventStoreCounter = lazyCounter("chase_sets_event_store_operations_total");
const eventStoreDuration = lazyHistogram("chase_sets_event_store_operation_duration_ms", {
  unit: "ms",
});
const eventStoreAppendAdvisoryLockHoldDuration = lazyHistogram(
  "chase_sets_event_store_append_advisory_lock_hold_duration_ms",
  {
    unit: "ms",
  },
);
const platformPolicyStaleServedAge = lazyHistogram("chase_sets_platform_policy_stale_served_age_ms", {
  unit: "ms",
});
const projectionBlockedStreams = lazyGauge("chase_sets_projection_blocked_streams");
const projectionPoisonEvents = lazyGauge("chase_sets_projection_poison_events");
const projectionStatusObservedTimestamp = lazyGauge("chase_sets_projection_status_observed_timestamp_seconds");
const realtimeConnectionCounter = lazyCounter("chase_sets_realtime_connections_total");
const realtimeActiveConnections = lazyUpDownCounter("chase_sets_realtime_active_connections");
const realtimeStreamDuration = lazyHistogram("chase_sets_realtime_stream_duration_ms", {
  unit: "ms",
});
const realtimeAuthorizationRejectedCounter = lazyCounter("chase_sets_realtime_authorization_rejected_total");
const realtimeBatchSize = lazyHistogram("chase_sets_realtime_batch_messages", {
  unit: "{message}",
});
const realtimeMessageCounter = lazyCounter("chase_sets_realtime_messages_total");
const realtimePayloadBytes = lazyHistogram("chase_sets_realtime_payload_bytes", {
  unit: "By",
});
const realtimeSyncRequiredCounter = lazyCounter("chase_sets_realtime_sync_required_total");
const realtimeWakeCounter = lazyCounter("chase_sets_realtime_wake_waits_total");
const realtimeWakeNotificationCounter = lazyCounter("chase_sets_realtime_wake_notifications_total");
const realtimeReadHubCounter = lazyCounter("chase_sets_realtime_read_hub_total");
const realtimeTopicLag = lazyHistogram("chase_sets_realtime_topic_lag", {
  unit: "{message}",
});
const ucpOperationCounter = lazyCounter("chase_sets_ucp_operations_total");
const ucpSignedWriteRejectedCounter = lazyCounter("chase_sets_ucp_signed_write_rejected_total");
const ucpSignatureVerificationFailedCounter = lazyCounter("chase_sets_ucp_signature_verification_failed_total");
const ucpIdempotencyCounter = lazyCounter("chase_sets_ucp_idempotency_total");
const mcpAuditCounter = lazyCounter("chase_sets_mcp_audit_records_total");
const publicPresenceWaitlistEventCounter = lazyCounter("chase_sets_public_presence_waitlist_events_total");
const itemDetailRailEventCounter = lazyCounter("chase_sets_marketplace_item_detail_rail_events_total");
const settlementOperationCounter = lazyCounter("chase_sets_settlement_operations_total");
const providerWebhookIngestionCounter = lazyCounter("chase_sets_stripe_webhook_ingestion_total");
const checkoutObservabilityEventCounter = lazyCounter("chase_sets_checkout_observability_events_total");
const postWriteConsistencyEventCounter = lazyCounter("chase_sets_post_write_consistency_events_total");
const catalogIntegrationOptionQueryCounter = lazyCounter("chase_sets_catalog_integration_option_queries_total");
const catalogIntegrationJobCounter = lazyCounter("chase_sets_catalog_integration_jobs_total");
const catalogControlPlaneEventCounter = lazyCounter("chase_sets_catalog_control_plane_events_total");
const projectionFreshnessEvaluationCounter = lazyCounter("chase_sets_projection_freshness_evaluations_total");
const projectionFreshnessWaitDuration = lazyHistogram("chase_sets_projection_freshness_wait_duration_ms", {
  unit: "ms",
});
const projectionFreshnessPendingCounter = lazyCounter("chase_sets_projection_freshness_pending_total");
const projectionFreshnessPendingLag = lazyHistogram("chase_sets_projection_freshness_pending_lag", {
  unit: "{global_position}",
});
const projectionFreshnessWakeRequestCounter = lazyCounter("chase_sets_projection_freshness_wake_requests_total");
const projectionFreshnessWakeEnqueueDuration = lazyHistogram(
  "chase_sets_projection_freshness_wake_enqueue_duration_ms",
  {
    unit: "ms",
  },
);
const projectionFreshnessWorkSignalErrorCounter = lazyCounter(
  "chase_sets_projection_freshness_work_signal_errors_total",
);
const projectionInlineApplyOutcomeCounter = lazyCounter("chase_sets_projection_inline_apply_outcomes_total");
const projectionInlineApplyDuration = lazyHistogram("chase_sets_projection_inline_apply_duration_ms", {
  unit: "ms",
});
const projectionWakeNotificationCounter = lazyCounter("chase_sets_projection_wake_notifications_total");
const projectionWakeNotificationPayloadBytes = lazyHistogram("chase_sets_projection_wake_notification_payload_bytes", {
  unit: "By",
});
const projectionWakeNotificationAge = lazyHistogram("chase_sets_projection_wake_notification_age_ms", {
  unit: "ms",
});
const projectionEventToTurn = lazyHistogram("chase_sets_projection_event_to_turn_ms", { unit: "ms" });
const projectionWakeRelayCatchUpCounter = lazyCounter("chase_sets_projection_wake_relay_catch_up_total");
const projectionWakeRelayCatchUpDuration = lazyHistogram("chase_sets_projection_wake_relay_catch_up_duration_ms", {
  unit: "ms",
});
const projectionWakeRelayCatchUpEventsCounter = lazyCounter("chase_sets_projection_wake_relay_catch_up_events_total");
const projectionWakeRelayFanOutCounter = lazyCounter("chase_sets_projection_wake_relay_fan_out_total");
const projectionWakeRelayFanOutIntentsCounter = lazyCounter("chase_sets_projection_wake_relay_fan_out_intents_total");
const projectionInterestIndexLookupCounter = lazyCounter("chase_sets_projection_interest_index_lookups_total");
const projectionInterestIndexLookupDuration = lazyHistogram("chase_sets_projection_interest_index_lookup_duration_ms", {
  unit: "ms",
});
const projectionWakeIntentEnqueueOutcomeCounter = lazyCounter(
  "chase_sets_projection_wake_intent_enqueue_outcomes_total",
);
const projectionWakeIntentCounter = lazyCounter("chase_sets_projection_wake_intents_total");
const projectionWakeIntentAttemptsExhaustedCounter = lazyCounter(
  "chase_sets_projection_wake_intent_attempts_exhausted_total",
);
const projectionWakeIntentQueueAge = lazyHistogram("chase_sets_projection_wake_intent_queue_age_ms", {
  unit: "ms",
});
const projectionWakeIntentProcessingDuration = lazyHistogram("chase_sets_projection_wake_intent_processing_ms", {
  unit: "ms",
});

export type PublicPresenceWaitlistAnalyticsSignal = Readonly<{
  event: string;
  section?: string | null;
  target?: string | null;
  field?: string | null;
  role?: string | null;
  interest?: string | null;
  variant?: string | null;
  status?: string | null;
}>;

export type ItemDetailRailAnalyticsSignal = Readonly<{
  event: string;
  intent?: string | null;
  workflow?: string | null;
  selection?: string | null;
  topic?: string | null;
  outcome?: string | null;
  gate?: string | null;
  viewer?: string | null;
  surface?: string | null;
  position?: number | null;
  queryHash?: string | null;
  resultSetKey?: string | null;
}>;

export type DiscoverySearchQuerySignal = Readonly<{
  queryHash: string;
  resultSetKey: string;
  filterState: string;
  sortOrder: string;
  cursorState: "fresh" | "cursor" | "restarted";
  resultCount: number | null;
  total: number | null;
  zeroResults: boolean | null;
  lexicalZero: boolean | null;
  interpretation: "applied" | "not-applied" | "unknown";
  retrievalMode: "lexical" | "rescue" | "structured" | "corrected" | null;
  outcome: "success" | "failure";
  normalizationDurationMs: number;
  retrievalDurationMs: number;
  totalDurationMs: number;
  queryEmbeddingOutcome: "cache-hit" | "joined" | "loaded" | "timeout" | "error" | "over-limit" | "not-attempted";
  queryEmbeddingWaiterDurationMs: number;
}>;

export type CheckoutObservabilityEventSignal = Readonly<{
  eventName: `checkout.${string}`;
  telemetryClass: string;
  alertClass: string;
  entrySource: string;
  actorMode: string;
  scenarioState: string;
  visibleState: string;
  sideEffectStatus: string;
  operatorSignalRequired?: boolean;
  readinessContract?: string | null;
  readinessSnapshotState?: string | null;
  sourceRevisionState?: string | null;
  freshWriteReceiptPresence?: string | null;
  supportReferencePresent?: boolean;
  performanceBudgetId?: string | null;
  providerCategory?: string | null;
  riskCategory?: string | null;
  downstreamStatus?: string | null;
  capabilityDecision?: string | null;
  freshStateScanResult?: string | null;
}>;

export type PostWriteConsistencyOutcome =
  | "projection_hit"
  | "fallback_used"
  | "fallback_failed"
  | "missing_strategy"
  | "optimistic_applied"
  | "freshness_timeout"
  | "rollback"
  | "reconciliation"
  | "stale_response_discard"
  | "handoff_parsed"
  | "handoff_satisfied"
  | "handoff_pending"
  | "handoff_expired"
  | "handoff_invalid"
  | "handoff_malformed"
  | "handoff_permanent"
  | "navigation_encoded"
  | "navigation_missing_receipt"
  | "read_data"
  | "read_pending"
  | "read_permanent";

export type PostWriteConsistencyEventSignal = Readonly<{
  boundedContextName: string;
  surface: string;
  strategy: string;
  outcome: PostWriteConsistencyOutcome;
  routeId?: string | null;
  routeTemplate?: string | null;
  correctionSource?: string | null;
  actorMode?: string | null;
  recoveryAction?: string | null;
  freshnessOutcome?: string | null;
  sourceContextName?: string | null;
  projectionName?: string | null;
  readModelTable?: string | null;
  fallbackId?: string | null;
  fallbackCategory?: string | null;
}>;

export type CatalogIntegrationOptionQuerySignal = Readonly<{
  providerKey: string;
  queryKind: string;
  cacheStatus: string;
  cacheSource: string;
  result: "success" | "failure";
  degraded: boolean;
  cacheOnly: boolean;
  forceRefresh: boolean;
}>;

export type CatalogIntegrationJobSignal = Readonly<{
  jobKind: string;
  result: string;
  operation: "integration-job" | "bulk-review-work-unit";
}>;

export type CatalogControlPlaneEventSignal = Readonly<{
  eventName: string;
  providerKey: string;
  unitKey: string;
  scopeId: string;
  profileRef: string;
  jobRefState: string;
  observationStatus: string;
  observationCountBucket: string;
  promotionResult: string;
  promotionCountBucket: string;
  blockerCategory: string;
  detourTarget: string;
  detourOutcome: string;
  roleBucket: string;
  readModelFreshness: string;
}>;

export type ProjectionFreshnessAuditSignal = Readonly<{
  type: "read-after-write.freshness";
  outcome: string;
  method: string;
  mountPath: string;
  routePaths: readonly string[];
  readAfterWriteHeaderPresent: boolean;
  readTargetContextHeaderPresent: boolean;
  readTargetContextHeaderValid: boolean;
  requestedTargetContextName: string | null;
  targetContextNames: readonly string[];
  waitMode: string;
  durationMs: number;
  receiptSourceContextNames: readonly string[];
  receiptSourceCount: number;
  receiptEventCount: number;
  dependencies: readonly Readonly<{
    targetContextName: string;
    projectionName: string;
  }>[];
  wakeRequestCount: number;
  workSignalError: "present" | null;
  pending: readonly Readonly<{
    targetContextName: string;
    projectionName: string;
    sourceContextName: string;
    globalPositionLag: string;
    state: string;
    lastError: "present" | null;
  }>[];
}>;

export type ProjectionFreshnessEvaluationMetric = Readonly<{
  attributes: Attributes;
  durationMs: number;
}>;

export type ProjectionFreshnessPendingMetric = Readonly<{
  attributes: Attributes;
  globalPositionLag: number;
}>;

export type ProjectionFreshnessWakeRequestMetric = Readonly<{
  attributes: Attributes;
  wakeRequestCount: number;
}>;

export type ProjectionFreshnessWakeEnqueueSignal = Readonly<{
  outcome: "completed" | "failed";
  priorityLane: string;
  requestCount: number;
  enqueuedCount: number;
  durationMs: number;
  sourceContextName?: string | null;
  targetContextName?: string | null;
  projectionName?: string | null;
  mountPath?: string | null;
  routePath?: string | null;
}>;

export type ProjectionFreshnessWakeEnqueueMetric = Readonly<{
  attributes: Attributes;
  durationMs: number;
}>;

export type ProjectionFreshnessWorkSignalErrorMetric = Readonly<{
  attributes: Attributes;
}>;

export type ProjectionInlineApplyOutcomeSignal = Readonly<{
  outcome: "applied" | "deferred" | "failed";
  reason: string;
  sourceContextName: string;
  targetContextName: string;
  projectionName: string;
  subscriptionName: string;
  durationMs: number;
}>;

export type ProjectionInlineApplyOutcomeMetric = Readonly<{
  attributes: Attributes;
  durationMs: number;
}>;

export type ProjectionWakeNotificationEmittedSignal = Readonly<{
  sourceContextName: string;
  streamCategory: string;
  eventCount: number;
  payloadBytes: number;
  emittedAt?: string | null;
}>;

export type ProjectionWakeRelayCatchUpSignal = Readonly<{
  sourceContextName: string;
  reason: "startup" | "notification" | "reconnect" | "schedule-ended";
  eventCount: number;
  cursorAdvanceCount: number;
  durationMs: number;
}>;

export type ProjectionWakeRelayFanOutSignal = Readonly<{
  sourceContextName: string | null;
  status: "enqueued" | "skipped" | "failed";
  reason?: string | null;
  priorityLane?: string | null;
  routingMode?: string | null;
  intentCount: number;
  enqueuedCount: number;
  notificationAgeMs?: number | null;
}>;

export type ProjectionInterestIndexLookupSignal = Readonly<{
  sourceContextName: string;
  targetContextName?: string | null;
  projectionName?: string | null;
  priorityLane?: string | null;
  outcome: "matched" | "no-interests" | "stale-index" | "failed";
  intentCount: number;
  durationMs: number;
}>;

export type ProjectionWakeIntentOutcomeSignal = Readonly<{
  outcome:
    | "completed"
    | "already-satisfied"
    | "not-ready"
    | "deferred"
    | "unknown-target"
    | "run-failed"
    | "attempts-exhausted"
    | "claim-lost";
  priorityLane: string;
  origin: string;
  sourceContextName: string;
  targetContextName: string;
  projectionName: string;
  queueAgeMs: number;
  attemptCount: number;
  processingDurationMs?: number | null;
  requeued?: boolean;
}>;

export type ProjectionWakeIntentEnqueueOutcomeSignal = Readonly<{
  outcome: "created" | "coalesced" | "requeued_completed" | "requeued_expired" | "blocked";
  sourceContextName: string;
  targetContextName: string;
  projectionName: string;
  priorityLane: string;
  origin: string;
  routingMode?: string | null;
}>;

export type ProjectionWakeIntentEnqueueOutcomeMetric = Readonly<{
  attributes: Attributes;
}>;

export type EventStoreAppendAdvisoryLockHoldSignal = Readonly<{
  durationMs: number;
  outcome: "committed" | "rolled_back" | "released";
  holderKind?: string | null;
  targetContextName?: string | null;
  sourceContextName?: string | null;
  projectionName?: string | null;
  subscriptionName?: string | null;
}>;

export type PlatformPolicyStaleServedSignal = Readonly<{
  policyKey: string;
  contextName: string;
  ageMs: number;
}>;

let runtime: ObservabilityRuntime | null = null;

type Meter = ReturnType<typeof metrics.getMeter>;
type CounterOptions = Parameters<Meter["createCounter"]>[1];
type HistogramOptions = Parameters<Meter["createHistogram"]>[1];
type UpDownCounterOptions = Parameters<Meter["createUpDownCounter"]>[1];

function lazyGauge(name: string): Gauge {
  let instrument: Gauge | undefined;
  return {
    record(value, attributes, activeContext) {
      const gauge = runtime?.config.enabled
        ? (instrument ??= metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createGauge(name))
        : metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createGauge(name);
      gauge.record(value, attributes, activeContext);
    },
  };
}

export function recordProjectionStatus(
  status: Readonly<{
    targetContextName: string;
    projectionName: string;
    blockedStreamCount: number;
    poisonEventCount: number;
  }>,
): void {
  if (
    !Number.isSafeInteger(status.blockedStreamCount) ||
    status.blockedStreamCount < 0 ||
    !Number.isSafeInteger(status.poisonEventCount) ||
    status.poisonEventCount < 0
  ) {
    return;
  }
  const attributes = {
    environment: runtime?.config.deploymentEnvironment ?? loadObservabilityConfig().deploymentEnvironment,
    target_context: boundedMetricLabel(status.targetContextName),
    projection: boundedMetricLabel(status.projectionName),
  };
  projectionBlockedStreams.record(status.blockedStreamCount, attributes);
  projectionPoisonEvents.record(status.poisonEventCount, attributes);
  projectionStatusObservedTimestamp.record(Date.now() / 1_000, attributes);
}

/** What became of a projection group's pass. `ended`: no verdict, because the worker stopped or lost the lease. */
export type ProjectionPassStep = "started" | "completed" | "failed" | "ended";

type ProjectionPassGroup = Readonly<{
  targetContextName: string;
  projectionName: string;
  /** Its sources do not wait for one another, so a completed pass may leave one of them stuck. */
  independentSources?: boolean;
  subscriptionRunners: readonly Readonly<{
    order: number;
    getStatus: () => SubscriptionPosition;
  }>[];
}>;
export type SubscriptionPosition = Readonly<{
  /** Whether a checkpoint was read; until then the positions mean nothing. */
  initialized: boolean;
  lastGlobalPosition: string;
  sourceHeadGlobalPosition: string;
  blockedStreamCount?: number;
}>;

// A failing group is tried again within its backoff (60 s at most) plus one native pass or
// recovery step (165 s at most). After a longer silence the worker is no longer trying it:
// the group is caught up, or another holder has it, such as an operator's rebuild.
const PROJECTION_PASS_RETRY_GAP_MS = 240_000;

/**
 * Whether the subscription that keeps a group from completing moved between two looks.
 * Subscriptions run in order, so it is the first that did not get as far as its source
 * was at the earlier look. Those before it advance with every new event, which says
 * nothing about the one that is stuck.
 */
function heldSubscriptionMoved(before: readonly SubscriptionPosition[], after: readonly SubscriptionPosition[]) {
  const known = (index: number) => before[index]!.initialized && after[index]!.initialized;
  const moved = (index: number) =>
    known(index) && BigInt(after[index]!.lastGlobalPosition) > BigInt(before[index]!.lastGlobalPosition);
  const held = after.findIndex(
    (now, index) => !known(index) || BigInt(now.lastGlobalPosition) < BigInt(before[index]!.sourceHeadGlobalPosition),
  );
  return held < 0 ? after.some((_, index) => moved(index)) : moved(held);
}

/**
 * Whether a source of a group with independent sources is stuck: it has a blocked stream,
 * or did not move between two looks though it was behind. Without an earlier look, being
 * behind is enough: a pass says nothing about the source it left there.
 */
function sourceStuck(before: SubscriptionPosition | undefined, now: SubscriptionPosition) {
  if ((now.blockedStreamCount ?? 0) > 0) return true;
  const reached = now.initialized ? BigInt(now.lastGlobalPosition) : 0n;
  if (!before?.initialized || !now.initialized) return reached < BigInt(now.sourceHeadGlobalPosition);
  return reached < BigInt(before.sourceHeadGlobalPosition) && reached <= BigInt(before.lastGlobalPosition);
}

/**
 * Publishes, for each projection group, whether this worker is trying to complete a pass
 * and when it last saw the group progress: a completed pass, or a moved checkpoint. A
 * group with independent sources completes none and makes no progress while one of them is
 * stuck, however far the others get. Both are read at export, so a pass that never ends
 * still shows. How long a group has gone without progress is for the alert to work out from
 * their history, which outlives a worker. Call once, after observability has started; the
 * result takes each step of a group's passes by its runner name, and where its subscriptions
 * are after it, in their order, when it is not this worker's runners that read them.
 */
export function trackProjectionPasses(
  groups: readonly ProjectionPassGroup[],
): (runnerName: string, step: ProjectionPassStep, positions?: readonly SubscriptionPosition[]) => void {
  const environment = runtime?.config.deploymentEnvironment ?? loadObservabilityConfig().deploymentEnvironment;
  const passes = new Map(
    groups.map((group) => [
      `${group.targetContextName}.${group.projectionName}`,
      {
        attributes: {
          environment,
          target_context: boundedMetricLabel(group.targetContextName),
          projection: boundedMetricLabel(group.projectionName),
        },
        independentSources: group.independentSources === true,
        subscriptions: [...group.subscriptionRunners].sort((left, right) => left.order - right.order),
        positions: undefined as readonly SubscriptionPosition[] | undefined,
        running: false,
        failedAt: Number.NEGATIVE_INFINITY,
        progressedAt: 0,
      },
    ]),
  );
  const meter = metrics.getMeter(OBSERVABILITY_SCOPE_NAME);
  meter.createObservableGauge("chase_sets_projection_pass_unfinished").addCallback((result) => {
    for (const pass of passes.values()) {
      const trying = pass.running || Date.now() - pass.failedAt <= PROJECTION_PASS_RETRY_GAP_MS;
      result.observe(trying ? 1 : 0, pass.attributes);
    }
  });
  meter.createObservableGauge("chase_sets_projection_pass_progress_timestamp_seconds").addCallback((result) => {
    for (const pass of passes.values()) result.observe(pass.progressedAt / 1_000, pass.attributes);
  });

  return (runnerName, step, read) => {
    const pass = passes.get(runnerName);
    if (!pass) return;
    pass.running = step === "started";
    if (step !== "completed" && step !== "failed") return;
    const before = pass.positions;
    const look = () => read ?? pass.subscriptions.map((subscription) => subscription.getStatus());
    let stuck = false;
    if (pass.independentSources) {
      pass.positions = look();
      stuck = pass.positions.some((now, index) => sourceStuck(before?.[index], now));
    }
    if (step === "completed" && !stuck) {
      pass.failedAt = Number.NEGATIVE_INFINITY;
      pass.progressedAt = Date.now();
      return;
    }
    pass.failedAt = Date.now();
    if (!pass.independentSources) pass.positions = look();
    if (!stuck && before && heldSubscriptionMoved(before, pass.positions!)) pass.progressedAt = Date.now();
  };
}

/**
 * Publishes since when the native host's schedule has left a projection group with something to do
 * without a turn. It is read at export and goes on rising while the schedule tells nothing, as when
 * its connection is lost. Call once the worker has such a schedule, after observability has started;
 * the result takes what the host tells.
 */
export function trackScheduleWait(): (waitedMs: number) => void {
  const environment = runtime?.config.deploymentEnvironment ?? loadObservabilityConfig().deploymentEnvironment;
  let since = Date.now();
  metrics
    .getMeter(OBSERVABILITY_SCOPE_NAME)
    .createObservableGauge("chase_sets_projection_schedule_waited_seconds")
    .addCallback((result) => result.observe(Math.max(0, Date.now() - since) / 1_000, { environment }));
  return (waitedMs) => {
    since = Date.now() - waitedMs;
  };
}

/**
 * Publishes how long the longest-waiting refund has waited, by stage: `reserved` here with no try to send it on
 * record, or `asked` of the payment processor and not confirmed. A third stage, `unread`, says how long ago that was last
 * read. All are read at export, so they go on rising while nothing is read. Call once, after observability has
 * started; the result takes each reading.
 */
export function trackWaitingRefunds(): (ages: Readonly<{ reservedSeconds: number; askedSeconds: number }>) => void {
  const environment = runtime?.config.deploymentEnvironment ?? loadObservabilityConfig().deploymentEnvironment;
  const since: Record<"reserved" | "asked" | "unread", number | null> = {
    reserved: null,
    asked: null,
    unread: Date.now(),
  };
  metrics
    .getMeter(OBSERVABILITY_SCOPE_NAME)
    .createObservableGauge("chase_sets_payments_refund_waiting_seconds")
    .addCallback((result) => {
      for (const [stage, from] of Object.entries(since)) {
        result.observe(from === null ? 0 : Math.max(0, Date.now() - from) / 1_000, { environment, stage });
      }
    });
  return ({ reservedSeconds, askedSeconds }) => {
    const now = Date.now();
    since.reserved = reservedSeconds > 0 ? now - reservedSeconds * 1_000 : null;
    since.asked = askedSeconds > 0 ? now - askedSeconds * 1_000 : null;
    since.unread = now;
  };
}

export function lazyCounter(name: string, options?: CounterOptions): Counter {
  let instrument: Counter | undefined;
  return {
    add(value, attributes, activeContext) {
      const counter = runtime?.config.enabled
        ? (instrument ??= metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createCounter(name, options))
        : metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createCounter(name, options);
      counter.add(value, attributes, activeContext);
    },
  };
}

function lazyHistogram(name: string, options?: HistogramOptions): Histogram {
  let instrument: Histogram | undefined;
  return {
    record(value, attributes, activeContext) {
      const histogram = runtime?.config.enabled
        ? (instrument ??= metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createHistogram(name, options))
        : metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createHistogram(name, options);
      histogram.record(value, attributes, activeContext);
    },
  };
}

function lazyUpDownCounter(name: string, options?: UpDownCounterOptions): UpDownCounter {
  let instrument: UpDownCounter | undefined;
  return {
    add(value, attributes, activeContext) {
      const counter = runtime?.config.enabled
        ? (instrument ??= metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createUpDownCounter(name, options))
        : metrics.getMeter(OBSERVABILITY_SCOPE_NAME).createUpDownCounter(name, options);
      counter.add(value, attributes, activeContext);
    },
  };
}

export function loadObservabilityConfig(
  env: NodeJS.ProcessEnv = process.env,
  defaults: Readonly<{
    serviceName?: string;
    serviceVersion?: string;
  }> = {},
): ObservabilityConfig {
  return {
    enabled: env.OBSERVABILITY_ENABLED !== "false",
    serviceName: nonEmpty(env.OTEL_SERVICE_NAME) ?? defaults.serviceName ?? DEFAULT_SERVICE_NAME,
    serviceVersion: nonEmpty(env.OTEL_SERVICE_VERSION) ?? defaults.serviceVersion,
    deploymentEnvironment: nonEmpty(env.DEPLOYMENT_ENVIRONMENT) ?? DEFAULT_ENVIRONMENT,
    otlpEndpoint: nonEmpty(env.OTEL_EXPORTER_OTLP_ENDPOINT) ?? DEFAULT_OTLP_ENDPOINT,
    otlpHeaders: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    tracesSampler: nonEmpty(env.OTEL_TRACES_SAMPLER) ?? "parentbased_traceidratio",
    tracesSamplerArg: nonEmpty(env.OTEL_TRACES_SAMPLER_ARG) ?? (env.NODE_ENV === "production" ? "0.1" : "1.0"),
    logFilePath: nonEmpty(env.LOG_FILE_PATH),
    logLevel: parseLogLevel(env.LOG_LEVEL),
    logExportMaxInFlight: parsePositiveInteger(
      env.LOG_EXPORT_MAX_IN_FLIGHT,
      DEFAULT_LOG_EXPORT_MAX_IN_FLIGHT,
      MAX_LOG_EXPORT_MAX_IN_FLIGHT,
    ),
    logExportQueueSize: parseNonNegativeInteger(
      env.LOG_EXPORT_QUEUE_SIZE,
      DEFAULT_LOG_EXPORT_QUEUE_SIZE,
      MAX_LOG_EXPORT_QUEUE_SIZE,
    ),
    resourceAttributes: parseResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES),
  };
}

export function startObservability(config = loadObservabilityConfig()): ObservabilityRuntime {
  if (runtime) {
    const started: Readonly<Record<string, unknown>> = runtime.config;
    const differs = Object.entries(config)
      .filter(([name, value]) => JSON.stringify(value) !== JSON.stringify(started[name]))
      .map(([name]) => name);
    if (differs.length > 0) {
      // The names only: a value may be a credential.
      runtime.logger.warn("Observability is already started; the first configuration stays in use.", {
        type: "observability.already_started",
        differs,
      });
    }
    return runtime;
  }

  const logger = createLogger(config);

  if (!config.enabled) {
    runtime = {
      config,
      logger,
      shutdown: async () => undefined,
    };
    logger.info("Observability is disabled.", { type: "observability.disabled" });
    return runtime;
  }

  applyOtelEnvironmentDefaults(config);

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      "service.name": config.serviceName,
      ...(config.serviceVersion ? { "service.version": config.serviceVersion } : {}),
      "deployment.environment": config.deploymentEnvironment,
      ...config.resourceAttributes,
    }),
    traceExporter: new OTLPTraceExporter({
      url: `${trimTrailingSlash(config.otlpEndpoint)}/v1/traces`,
      headers: config.otlpHeaders,
    }),
    metricReader: new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({
        url: `${trimTrailingSlash(config.otlpEndpoint)}/v1/metrics`,
        headers: config.otlpHeaders,
      }),
    }),
    instrumentations: [
      getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-fs": { enabled: false },
        // The worker queries all day outside any span. A trace of one such query explains nothing and costs CPU.
        "@opentelemetry/instrumentation-pg": { requireParentSpan: true },
        "@opentelemetry/instrumentation-undici": {
          ignoreRequestHook: () => context.active().getValue(originOnlyFetchContextKey) === true,
        },
      }),
    ],
  });

  try {
    sdk.start();
    logger.info("Observability started.", {
      type: "observability.started",
      otlpEndpoint: config.otlpEndpoint,
      tracesSampler: config.tracesSampler,
      tracesSamplerArg: config.tracesSamplerArg,
    });
    void warnIfCollectorUnavailable(config, logger);
  } catch (error) {
    logger.warn("Observability failed to start; continuing without telemetry export.", {
      type: "observability.start_failed",
      error: errorToFields(error),
    });
  }

  runtime = {
    config,
    logger,
    shutdown: async () => {
      const stopped = Promise.all([
        flushLogExports(),
        sdk.shutdown().catch((error: unknown) => {
          logger.warn("Observability shutdown failed.", {
            type: "observability.shutdown_failed",
            error: errorToFields(error),
          });
        }),
      ]);
      // A collector that answers nothing must not hold the process past its time to stop.
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<true>((resolve) => {
        timeout = setTimeout(() => resolve(true), config.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS);
      });
      if ((await Promise.race([stopped, timedOut])) === true) {
        logger.warn("Observability shutdown did not finish in time; telemetry still held is lost.", {
          type: "observability.shutdown_timed_out",
        });
      }
      clearTimeout(timeout);
    },
  };

  return runtime;
}

export function createObservabilityPrelude(serviceName: string): ObservabilityRuntime {
  return startObservability(
    loadObservabilityConfig(process.env, {
      serviceName,
      serviceVersion: "0.1.0",
    }),
  );
}

export function getObservabilityRuntime(): ObservabilityRuntime {
  return runtime ?? startObservability();
}

export function createLogger(config = loadObservabilityConfig()): Logger {
  const structuredLogExporter = createStructuredLogExporter(config);

  function emit(level: LogLevel, message: string, fields: LogFields) {
    const spanContext = trace.getSpanContext(context.active());
    const entry = sanitizeLogFields({
      timestamp: new Date().toISOString(),
      level,
      message,
      service: config.serviceName,
      environment: config.deploymentEnvironment,
      traceId: spanContext?.traceId,
      spanId: spanContext?.spanId,
      ...fields,
    });
    const line = JSON.stringify(entry);

    writeLogFile(config.logFilePath, line);
    structuredLogExporter.add(entry);

    if (level === "error") {
      console.error(line);
      return;
    }

    if (level === "warn") {
      console.warn(line);
      return;
    }

    console.log(line);
  }

  function write(level: LogLevel, message: string, fields: LogFields = {}) {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[config.logLevel]) {
      return;
    }

    // Logging must never fail its caller.
    try {
      emit(level, message, fields);
    } catch {
      try {
        emit(level, message, { type: "observability.log_fields_unreadable" });
      } catch {
        // Nothing is left to try.
      }
    }
  }

  return {
    debug: (message, fields) => write("debug", message, fields),
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}

export function attachActiveTraceContext(eventContext: EventStoreContext): EventStoreContext {
  const spanContext = trace.getSpanContext(context.active());

  if (!spanContext?.traceId || !spanContext.spanId) {
    return eventContext;
  }

  return {
    ...eventContext,
    trace: {
      ...eventContext.trace,
      traceId: spanContext.traceId,
      spanId: spanContext.spanId,
      traceState: spanContext.traceState?.serialize(),
    },
  };
}

export async function fetchWithOriginOnlyTrace(request: Request): Promise<Response> {
  const parent = propagation.deleteBaggage(context.active());
  const destination = new URL(request.url);
  const span = tracer.startSpan(
    "HTTP client (origin only)",
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "http.request.method": request.method,
        "server.address": destination.hostname,
        "server.port": destination.port ? Number(destination.port) : undefined,
        "url.scheme": destination.protocol.slice(0, -1),
      },
    },
    parent,
  );
  const traceContext = trace.setSpan(parent, span);
  const carrier: Record<string, string> = {};
  propagation.inject(traceContext, carrier);
  const headers = new Headers(request.headers);
  for (const name of ["traceparent", "tracestate"]) {
    const value = carrier[name];
    headers.delete(name);
    if (value) headers.set(name, value);
  }
  headers.delete("baggage");
  try {
    const response = await context.with(traceContext.setValue(originOnlyFetchContextKey, true), () =>
      fetch(request, { headers }),
    );
    span.setAttribute("http.response.status_code", response.status);
    if (response.status >= 400) span.setStatus({ code: SpanStatusCode.ERROR });
    return response;
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}

/** A route the router matched for a request, as `matchedRoutes` of `hono/route` gives it. */
type MatchedHttpRoute = Readonly<{ method: string; path: string }>;

/**
 * The route a request is counted, traced and logged under: the pattern of the first matched route that is
 * not for many paths, with every parameter as `:id`, which is how the native API host writes the same
 * route. Failing that it is the pattern of a handler of one method for many paths, such as one that serves
 * files. The path that was asked for is never part of it, so a request that only middleware matched, which
 * is for every method, has one fixed label.
 */
export function httpRouteLabel(matched: readonly MatchedHttpRoute[]): string {
  const template = (
    matched.find((route) => !route.path.includes("*")) ?? matched.find((route) => route.method !== "ALL")
  )?.path;
  if (template === undefined) {
    return "unmatched";
  }
  return template
    .split("/")
    .map((part) => (part.startsWith(":") ? ":id" : part))
    .join("/");
}

/** `matchedRoutes` is that of `hono/route`; this package does not depend on Hono. */
export function createHonoObservabilityMiddleware<
  C extends {
    req: {
      raw: Request;
      method: string;
    };
    res?: Response;
  },
>(matchedRoutes: (c: C) => readonly MatchedHttpRoute[], logger = getObservabilityRuntime().logger) {
  return async function observabilityMiddleware(c: C, next: () => Promise<void>): Promise<void> {
    const request = c.req.raw;
    const url = new URL(request.url);
    const method = c.req.method.toUpperCase();
    const route = httpRouteLabel(matchedRoutes(c));
    const extracted = propagation.extract(context.active(), request.headers, headersGetter);
    const attributes = {
      "http.request.method": method,
      "http.route": route,
      "url.scheme": url.protocol.replace(":", ""),
      "server.address": url.hostname,
    };
    const startedAt = performance.now();

    await context.with(extracted, async () =>
      tracer.startActiveSpan(
        `HTTP ${method} ${route}`,
        {
          kind: SpanKind.SERVER,
          attributes,
        },
        async (span) => {
          let status = 500;
          try {
            await next();
            status = c.res?.status ?? 200;
            span.setAttribute("http.response.status_code", status);
            if (status >= 500) {
              span.setStatus({ code: SpanStatusCode.ERROR });
            }
          } catch (error) {
            span.recordException(normalizeError(error));
            span.setStatus({ code: SpanStatusCode.ERROR });
            logger.error("Unhandled request error.", {
              type: "http.request.error",
              route,
              method,
              error: errorToFields(error),
            });
            throw error;
          } finally {
            const durationMs = performance.now() - startedAt;
            const metricAttributes = {
              method,
              route,
              status_class: toStatusClass(status),
            };
            requestCounter.add(1, metricAttributes);
            requestDuration.record(durationMs, metricAttributes);
            logger.info("HTTP request completed.", {
              type: "http.request.completed",
              method,
              route,
              status,
              statusClass: toStatusClass(status),
              durationMs: Math.round(durationMs),
            });
            span.end();
          }
        },
      ),
    );
  };
}

export async function observeEventStoreOperation<T>(
  operation: string,
  attributes: Attributes,
  work: () => Promise<T>,
): Promise<T> {
  return observeOperation({
    name: `event_store.${operation}`,
    attributes,
    counter: eventStoreCounter,
    duration: eventStoreDuration,
    work,
  });
}

export function recordEventStoreAppendAdvisoryLockHold(event: EventStoreAppendAdvisoryLockHoldSignal): void {
  if (!Number.isFinite(event.durationMs)) {
    return;
  }

  eventStoreAppendAdvisoryLockHoldDuration.record(Math.max(0, Math.round(event.durationMs)), {
    outcome: boundedMetricLabel(event.outcome),
    holder_kind: boundedMetricLabel(event.holderKind),
    target_context: boundedMetricLabel(event.targetContextName),
    source_context: boundedMetricLabel(event.sourceContextName),
    projection: boundedMetricLabel(event.projectionName),
    subscription: boundedMetricLabel(event.subscriptionName),
  });
}

/**
 * One sample per policy resolution served from a loaded candidate set
 * because the refresh read failed. The value is that set's age.
 */
export function recordPlatformPolicyStaleServed(event: PlatformPolicyStaleServedSignal): void {
  if (!Number.isFinite(event.ageMs)) {
    return;
  }

  platformPolicyStaleServedAge.record(Math.max(0, Math.round(event.ageMs)), {
    policy_key: boundedMetricLabel(event.policyKey),
    context: boundedMetricLabel(event.contextName),
  });
}

export function recordRealtimeConnectionOpened(
  event: Readonly<{
    storeNames: readonly string[];
    topics: readonly string[];
  }>,
): void {
  realtimeConnectionCounter.add(1, {
    store_count: boundedCountLabel(event.storeNames.length),
    topic_count: boundedCountLabel(event.topics.length),
  });
  realtimeActiveConnections.add(1);
}

export function recordRealtimeConnectionClosed(
  event: Readonly<{
    durationMs: number;
  }>,
): void {
  realtimeActiveConnections.add(-1);
  realtimeStreamDuration.record(event.durationMs);
}

export function recordRealtimeAuthorizationRejected(
  event: Readonly<{
    reason: string;
    topics: readonly string[];
  }>,
): void {
  realtimeAuthorizationRejectedCounter.add(1, {
    reason: boundedMetricLabel(event.reason),
    topic_count: boundedCountLabel(event.topics.length),
  });
}

export function recordRealtimeBatchRead(
  event: Readonly<{
    messageCount: number;
    expiredContextCount: number;
    storeNames: readonly string[];
    topicLags?: readonly Readonly<{
      contextName: string;
      topic: string;
      lag: number;
    }>[];
  }>,
): void {
  realtimeBatchSize.record(event.messageCount, {
    store_count: boundedCountLabel(event.storeNames.length),
    expired_context_count: boundedCountLabel(event.expiredContextCount),
  });

  for (const lag of event.topicLags ?? []) {
    realtimeTopicLag.record(lag.lag, {
      context: boundedMetricLabel(lag.contextName),
      topic_family: boundedMetricLabel(lag.topic.split(":")[0]),
    });
  }
}

export function recordRealtimeMessageSent(
  event: Readonly<{
    contextName: string;
    eventKind: string;
    payloadBytes?: number;
  }>,
): void {
  realtimeMessageCounter.add(1, {
    context: boundedMetricLabel(event.contextName),
    event_kind: boundedMetricLabel(event.eventKind),
  });
  if (event.payloadBytes !== undefined) {
    realtimePayloadBytes.record(event.payloadBytes, {
      context: boundedMetricLabel(event.contextName),
      event_kind: boundedMetricLabel(event.eventKind),
    });
  }
}

export function recordRealtimeSyncRequired(
  event: Readonly<{
    reason: string;
    contexts: readonly string[];
    payloadBytes?: number;
  }>,
): void {
  for (const contextName of event.contexts) {
    realtimeSyncRequiredCounter.add(1, {
      context: boundedMetricLabel(contextName),
      reason: boundedMetricLabel(event.reason),
    });
    if (event.payloadBytes !== undefined) {
      realtimePayloadBytes.record(event.payloadBytes, {
        context: boundedMetricLabel(contextName),
        event_kind: "sync.required",
      });
    }
  }
}

export function recordRealtimeWakeWaitEnded(
  event: Readonly<{
    result: string;
  }>,
): void {
  realtimeWakeCounter.add(1, {
    result: boundedMetricLabel(event.result),
  });
}

export function recordRealtimeWakeNotificationReceived(
  event: Readonly<{
    matchedWaiterCount: number;
  }>,
): void {
  realtimeWakeNotificationCounter.add(1, {
    matched: event.matchedWaiterCount > 0,
  });
}

export function recordRealtimeReadHub(
  event: Readonly<{
    action: "started" | "coalesced";
    topics: readonly string[];
  }>,
): void {
  realtimeReadHubCounter.add(1, {
    action: event.action,
    topic_count: boundedCountLabel(event.topics.length),
  });
}

export function recordUcpOperationCompleted(
  event: Readonly<{
    transport: string;
    operation: string;
    status: string;
  }>,
): void {
  ucpOperationCounter.add(1, {
    transport: boundedMetricLabel(event.transport),
    operation: boundedMetricLabel(event.operation),
    status: boundedMetricLabel(event.status),
  });
}

export function recordMcpAuditRecord(
  event: Readonly<{
    outcome: string;
    method: string;
    toolName?: string | null;
    resourceUri?: string | null;
    auditEventName?: string | null;
    targetType?: string | null;
    reason?: string | null;
  }>,
): void {
  mcpAuditCounter.add(1, {
    outcome: event.outcome,
    method: event.method,
    tool: boundedMetricLabel(event.toolName ?? "none"),
    resource: event.resourceUri ? "present" : "none",
    audit_event: boundedMetricLabel(event.auditEventName ?? "none"),
    target_type: boundedMetricLabel(event.targetType ?? "none"),
    reason: normalizeReason(event.reason ?? "none"),
  });
}

export function recordSettlementOperationSignal(
  event: Readonly<{
    kind: string;
    providerName?: string | null;
    setupSurface?: string | null;
    safeCategory?: string | null;
    readinessStatus?: string | null;
  }>,
): void {
  settlementOperationCounter.add(1, {
    kind: event.kind,
    provider: event.providerName ?? "unknown",
    setup_surface: event.setupSurface ?? "none",
    safe_category: event.safeCategory ?? "none",
    readiness_status: event.readinessStatus ?? "unknown",
  });
}

export type ProviderWebhookIngestionSignal = Readonly<{
  endpoint: "payments" | "settlement";
  failureClass: string | null;
  outcome: "processed" | "ignored" | "failed";
  statusCode: number;
  retryable: boolean;
  providerEventId?: string | null;
  eventKind?: string | null;
  invariantCode?: string;
}>;

export function recordProviderWebhookIngestion(event: ProviderWebhookIngestionSignal): void {
  providerWebhookIngestionCounter.add(1, {
    endpoint: event.endpoint,
    failure_class: boundedMetricLabel(event.failureClass ?? "none"),
    outcome: event.outcome,
    status_code: event.statusCode,
    retryable: event.retryable ? "true" : "false",
    event_kind: boundedMetricLabel(event.eventKind ?? "none"),
    invariant_code:
      /^(RecordPayment(Authorization|Capture|Failure|EarlyFraudWarning|FraudReviewOpened|FraudReviewClosed|LiabilityShiftOutcome)|CancelPayment):validation_failed$/.test(
        event.invariantCode ?? "",
      )
        ? event.invariantCode!
        : "none",
  });
}

export function recordDiscoverySearchQuerySignal(event: DiscoverySearchQuerySignal): void {
  const attributes = {
    filter_state: event.filterState,
    sort_order: event.sortOrder,
    cursor_state: event.cursorState,
    zero_results: event.zeroResults === null ? "unknown" : String(event.zeroResults),
    lexical_zero: event.lexicalZero === null ? "unknown" : String(event.lexicalZero),
    interpretation: event.interpretation,
    retrieval_mode: event.retrievalMode ?? "unknown",
    outcome: event.outcome,
    query_embedding_outcome: event.queryEmbeddingOutcome,
  };
  discoverySearchQueryCounter.add(1, {
    ...attributes,
  });
  discoverySearchQueryDuration.record(event.normalizationDurationMs, { ...attributes, phase: "normalization" });
  discoverySearchQueryDuration.record(event.retrievalDurationMs, { ...attributes, phase: "retrieval" });
  discoverySearchQueryDuration.record(event.totalDurationMs, { ...attributes, phase: "total" });
  if (event.queryEmbeddingOutcome !== "not-attempted" && event.queryEmbeddingOutcome !== "over-limit") {
    discoveryQueryEmbeddingWaiterDuration.record(event.queryEmbeddingWaiterDurationMs, {
      outcome: event.queryEmbeddingOutcome,
    });
  }
}

export function recordDiscoveryQueryEmbeddingLoad(
  event: Readonly<{
    outcome: "loaded" | "timeout" | "error";
    durationMs: number;
  }>,
): void {
  discoveryQueryEmbeddingLoadDuration.record(event.durationMs, { outcome: event.outcome });
}

export function checkoutObservabilityEventAttributes(event: CheckoutObservabilityEventSignal): Attributes {
  return {
    context: "checkout",
    event_name: boundedMetricLabel(event.eventName),
    telemetry_class: boundedMetricLabel(event.telemetryClass),
    alert_class: boundedMetricLabel(event.alertClass),
    entry_source: boundedMetricLabel(event.entrySource),
    actor_mode: boundedMetricLabel(event.actorMode),
    scenario_state: boundedMetricLabel(event.scenarioState),
    visible_state: boundedMetricLabel(event.visibleState),
    side_effect_status: boundedMetricLabel(event.sideEffectStatus),
    operator_signal_required: event.operatorSignalRequired === true ? "true" : "false",
    readiness_contract: boundedMetricLabel(event.readinessContract),
    readiness_snapshot_state: boundedMetricLabel(event.readinessSnapshotState),
    source_revision_state: boundedMetricLabel(event.sourceRevisionState),
    fresh_write_receipt_presence: boundedMetricLabel(event.freshWriteReceiptPresence),
    support_reference_present: event.supportReferencePresent === true ? "true" : "false",
    performance_budget_id: boundedMetricLabel(event.performanceBudgetId),
    provider_category: boundedMetricLabel(event.providerCategory),
    risk_category: boundedMetricLabel(event.riskCategory),
    downstream_status: boundedMetricLabel(event.downstreamStatus),
    capability_decision: boundedMetricLabel(event.capabilityDecision),
    fresh_state_scan_result: boundedMetricLabel(event.freshStateScanResult),
  };
}

export function recordCheckoutObservabilityEvent(event: CheckoutObservabilityEventSignal): void {
  checkoutObservabilityEventCounter.add(1, checkoutObservabilityEventAttributes(event));
}

export function postWriteConsistencyEventAttributes(event: PostWriteConsistencyEventSignal): Attributes {
  return {
    type: "post-write.consistency",
    context: boundedMetricLabel(event.boundedContextName),
    surface: boundedMetricLabel(event.surface),
    strategy: boundedMetricLabel(event.strategy),
    outcome: event.outcome,
    route_id: boundedRouteIdLabel(event.routeId),
    route_template: boundedRouteTemplateLabel(event.routeTemplate),
    correction_source: boundedMetricLabel(event.correctionSource),
    actor_mode: boundedMetricLabel(event.actorMode),
    recovery_action: boundedMetricLabel(event.recoveryAction),
    freshness_outcome: boundedMetricLabel(event.freshnessOutcome),
    source_context: boundedMetricLabel(event.sourceContextName),
    projection: boundedMetricLabel(event.projectionName),
    read_model_table: boundedMetricLabel(event.readModelTable),
    fallback_id: boundedMetricLabel(event.fallbackId),
    fallback_category: boundedMetricLabel(event.fallbackCategory),
  };
}

export function recordPostWriteConsistencyEvent(event: PostWriteConsistencyEventSignal): void {
  postWriteConsistencyEventCounter.add(1, postWriteConsistencyEventAttributes(event));
}

export function catalogIntegrationOptionQueryAttributes(event: CatalogIntegrationOptionQuerySignal): Attributes {
  return {
    context: "catalog",
    provider: boundedMetricLabel(event.providerKey),
    query_kind: boundedMetricLabel(event.queryKind),
    cache_status: boundedMetricLabel(event.cacheStatus),
    cache_source: boundedMetricLabel(event.cacheSource),
    result: event.result,
    degraded: event.degraded,
    cache_only: event.cacheOnly,
    force_refresh: event.forceRefresh,
  };
}

export function recordCatalogIntegrationOptionQuery(event: CatalogIntegrationOptionQuerySignal): void {
  catalogIntegrationOptionQueryCounter.add(1, catalogIntegrationOptionQueryAttributes(event));
}

export function catalogIntegrationJobAttributes(event: CatalogIntegrationJobSignal): Attributes {
  return {
    context: "catalog",
    operation: event.operation,
    job_kind: boundedMetricLabel(event.jobKind),
    result: boundedMetricLabel(event.result),
  };
}

export function recordCatalogIntegrationJob(event: CatalogIntegrationJobSignal): void {
  catalogIntegrationJobCounter.add(1, catalogIntegrationJobAttributes(event));
}

export function catalogControlPlaneEventAttributes(event: CatalogControlPlaneEventSignal): Attributes {
  return {
    context: "catalog",
    event: boundedMetricLabel(event.eventName),
    provider: boundedMetricLabel(event.providerKey),
    unit: boundedMetricLabel(event.unitKey),
    scope: boundedMetricLabel(event.scopeId),
    profile: boundedMetricLabel(event.profileRef),
    job_ref: boundedMetricLabel(event.jobRefState),
    observation_status: boundedMetricLabel(event.observationStatus),
    observation_count: boundedMetricLabel(event.observationCountBucket),
    promotion_result: boundedMetricLabel(event.promotionResult),
    promotion_count: boundedMetricLabel(event.promotionCountBucket),
    blocker_category: boundedMetricLabel(event.blockerCategory),
    detour_target: boundedMetricLabel(event.detourTarget),
    detour_outcome: boundedMetricLabel(event.detourOutcome),
    role_bucket: boundedMetricLabel(event.roleBucket),
    read_model_freshness: boundedMetricLabel(event.readModelFreshness),
  };
}

export function recordCatalogControlPlaneEvent(event: CatalogControlPlaneEventSignal): void {
  catalogControlPlaneEventCounter.add(1, catalogControlPlaneEventAttributes(event));
}

/** A caller chooses both counts of its receipt, they multiply as labels, and a meter keeps only so many label sets. */
const MAX_RECEIPT_COUNT_LABEL = 3;

export function projectionFreshnessAuditMetricRecords(event: ProjectionFreshnessAuditSignal): Readonly<{
  evaluations: readonly ProjectionFreshnessEvaluationMetric[];
  pending: readonly ProjectionFreshnessPendingMetric[];
  wakeRequests: readonly ProjectionFreshnessWakeRequestMetric[];
  workSignalErrors: readonly ProjectionFreshnessWorkSignalErrorMetric[];
}> {
  const routePaths = event.routePaths.length > 0 ? event.routePaths : ["unmatched"];
  const targetContexts =
    event.dependencies.length > 0
      ? event.dependencies
      : event.targetContextNames.map((targetContextName) => ({
          targetContextName,
          projectionName: "none",
        }));
  const targetDependencies =
    targetContexts.length > 0 ? targetContexts : [{ targetContextName: "none", projectionName: "none" }];
  const sourceContexts = event.receiptSourceContextNames.length > 0 ? event.receiptSourceContextNames : ["none"];
  const receiptStatus = event.readAfterWriteHeaderPresent ? "present" : "missing";
  const targetHeaderStatus = event.readTargetContextHeaderPresent
    ? event.readTargetContextHeaderValid
      ? "present_valid"
      : "present_invalid"
    : "missing";
  const workSignalAttributes = {
    outcome: boundedMetricLabel(event.outcome),
    wait_mode: boundedMetricLabel(event.waitMode),
  };

  return {
    evaluations: routePaths.flatMap((routePath) =>
      targetDependencies.flatMap((dependency) =>
        sourceContexts.map((sourceContextName) => ({
          durationMs: Math.max(0, Math.round(event.durationMs)),
          attributes: {
            type: "read-after-write.freshness",
            outcome: boundedMetricLabel(event.outcome),
            method: boundedMetricLabel(event.method.toUpperCase()),
            mount_path: boundedRouteTemplateLabel(event.mountPath),
            route_path: boundedRouteTemplateLabel(routePath),
            target_context: boundedMetricLabel(dependency.targetContextName),
            projection: boundedMetricLabel(dependency.projectionName),
            source_context: boundedMetricLabel(sourceContextName),
            wait_mode: boundedMetricLabel(event.waitMode),
            receipt: receiptStatus,
            target_context_header: targetHeaderStatus,
            receipt_source_count: Math.min(event.receiptSourceCount, MAX_RECEIPT_COUNT_LABEL),
            receipt_event_count: Math.min(event.receiptEventCount, MAX_RECEIPT_COUNT_LABEL),
          },
        })),
      ),
    ),
    pending: routePaths.flatMap((routePath) =>
      event.pending.map((pending) => ({
        globalPositionLag: coerceMetricNumber(pending.globalPositionLag),
        attributes: {
          type: "read-after-write.freshness",
          outcome: boundedMetricLabel(event.outcome),
          method: boundedMetricLabel(event.method.toUpperCase()),
          mount_path: boundedRouteTemplateLabel(event.mountPath),
          route_path: boundedRouteTemplateLabel(routePath),
          target_context: boundedMetricLabel(pending.targetContextName),
          projection: boundedMetricLabel(pending.projectionName),
          source_context: boundedMetricLabel(pending.sourceContextName),
          wait_mode: boundedMetricLabel(event.waitMode),
          state: boundedMetricLabel(pending.state),
          last_error: pending.lastError === "present" ? "present" : "none",
        },
      })),
    ),
    wakeRequests:
      event.wakeRequestCount > 0
        ? [{ wakeRequestCount: event.wakeRequestCount, attributes: workSignalAttributes }]
        : [],
    workSignalErrors: event.workSignalError === "present" ? [{ attributes: workSignalAttributes }] : [],
  };
}

export function recordProjectionFreshnessAudit(event: ProjectionFreshnessAuditSignal): void {
  const records = projectionFreshnessAuditMetricRecords(event);
  for (const evaluation of records.evaluations) {
    projectionFreshnessEvaluationCounter.add(1, evaluation.attributes);
    projectionFreshnessWaitDuration.record(evaluation.durationMs, evaluation.attributes);
  }
  for (const pending of records.pending) {
    projectionFreshnessPendingCounter.add(1, pending.attributes);
    projectionFreshnessPendingLag.record(pending.globalPositionLag, pending.attributes);
  }
  for (const wakeRequest of records.wakeRequests) {
    projectionFreshnessWakeRequestCounter.add(wakeRequest.wakeRequestCount, wakeRequest.attributes);
  }
  for (const workSignalError of records.workSignalErrors) {
    projectionFreshnessWorkSignalErrorCounter.add(1, workSignalError.attributes);
  }
}

export function projectionInlineApplyOutcomeMetricRecord(
  event: ProjectionInlineApplyOutcomeSignal,
): ProjectionInlineApplyOutcomeMetric {
  return {
    attributes: {
      outcome: boundedMetricLabel(event.outcome),
      reason: boundedMetricLabel(event.reason),
      source_context: boundedMetricLabel(event.sourceContextName),
      target_context: boundedMetricLabel(event.targetContextName),
      projection: boundedMetricLabel(event.projectionName),
      subscription: boundedMetricLabel(event.subscriptionName),
    },
    durationMs: Number.isFinite(event.durationMs) ? Math.max(0, Math.round(event.durationMs)) : 0,
  };
}

export function recordProjectionInlineApplyOutcome(event: ProjectionInlineApplyOutcomeSignal): void {
  const record = projectionInlineApplyOutcomeMetricRecord(event);
  projectionInlineApplyOutcomeCounter.add(1, record.attributes);
  projectionInlineApplyDuration.record(record.durationMs, record.attributes);
}

export function projectionFreshnessWakeEnqueueMetricRecord(
  event: ProjectionFreshnessWakeEnqueueSignal,
): ProjectionFreshnessWakeEnqueueMetric {
  return {
    durationMs: Math.max(0, Math.round(event.durationMs)),
    attributes: {
      outcome: boundedMetricLabel(event.outcome),
      priority_lane: boundedMetricLabel(event.priorityLane),
      source_context: boundedMetricLabel(event.sourceContextName),
      target_context: boundedMetricLabel(event.targetContextName),
      projection: boundedMetricLabel(event.projectionName),
      mount_path: boundedRouteTemplateLabel(event.mountPath),
      route_path: boundedRouteTemplateLabel(event.routePath),
      request_count: Math.max(0, Math.floor(event.requestCount)),
      enqueued_count: Math.max(0, Math.floor(event.enqueuedCount)),
    },
  };
}

export function recordProjectionFreshnessWakeEnqueue(event: ProjectionFreshnessWakeEnqueueSignal): void {
  const record = projectionFreshnessWakeEnqueueMetricRecord(event);
  projectionFreshnessWakeEnqueueDuration.record(record.durationMs, record.attributes);
}

export function recordProjectionWakeNotificationEmitted(event: ProjectionWakeNotificationEmittedSignal): void {
  const sourceContext = boundedMetricLabel(event.sourceContextName);
  projectionWakeNotificationCounter.add(1, {
    source_context: sourceContext,
    stream_category: boundedMetricLabel(event.streamCategory),
  });
  projectionWakeNotificationPayloadBytes.record(event.payloadBytes, {
    source_context: sourceContext,
  });
}

/**
 * How long an event of a group that the native host's schedule runs took to the end of the turn that
 * applied it, by how the group came to that turn: a `stored` wake, or the host `told` of the event.
 */
export function recordProjectionEventToTurn(turn: Readonly<{ wake: "stored" | "told"; durationMs: number }>): void {
  if (Number.isFinite(turn.durationMs)) projectionEventToTurn.record(Math.max(0, turn.durationMs), { wake: turn.wake });
}

export function recordProjectionWakeRelayCatchUp(event: ProjectionWakeRelayCatchUpSignal): void {
  const attributes = {
    source_context: boundedMetricLabel(event.sourceContextName),
    reason: boundedMetricLabel(event.reason),
  };
  projectionWakeRelayCatchUpCounter.add(1, attributes);
  if (Number.isFinite(event.durationMs)) {
    projectionWakeRelayCatchUpDuration.record(Math.max(0, event.durationMs), attributes);
  }
  if (event.eventCount > 0) {
    projectionWakeRelayCatchUpEventsCounter.add(event.eventCount, attributes);
  }
}

export function recordProjectionWakeRelayFanOut(event: ProjectionWakeRelayFanOutSignal): void {
  const sourceContext = boundedMetricLabel(event.sourceContextName);
  const priorityLane = boundedMetricLabel(event.priorityLane);
  const routingMode = boundedMetricLabel(event.routingMode);
  projectionWakeRelayFanOutCounter.add(1, {
    source_context: sourceContext,
    status: boundedMetricLabel(event.status),
    reason: boundedMetricLabel(event.reason),
    priority_lane: priorityLane,
    routing_mode: routingMode,
  });
  if (event.enqueuedCount > 0) {
    projectionWakeRelayFanOutIntentsCounter.add(event.enqueuedCount, {
      source_context: sourceContext,
      priority_lane: priorityLane,
      routing_mode: routingMode,
    });
  }
  if (
    typeof event.notificationAgeMs === "number" &&
    Number.isFinite(event.notificationAgeMs) &&
    event.notificationAgeMs >= 0
  ) {
    projectionWakeNotificationAge.record(event.notificationAgeMs, {
      source_context: sourceContext,
    });
  }
}

export function projectionWakeIntentEnqueueOutcomeMetricRecord(
  event: ProjectionWakeIntentEnqueueOutcomeSignal,
): ProjectionWakeIntentEnqueueOutcomeMetric {
  return {
    attributes: {
      outcome: boundedMetricLabel(event.outcome),
      source_context: boundedMetricLabel(event.sourceContextName),
      target_context: boundedMetricLabel(event.targetContextName),
      projection: boundedMetricLabel(event.projectionName),
      priority_lane: boundedMetricLabel(event.priorityLane),
      origin: boundedMetricLabel(event.origin),
      routing_mode: boundedMetricLabel(event.routingMode),
    },
  };
}

export function recordProjectionWakeIntentEnqueueOutcome(event: ProjectionWakeIntentEnqueueOutcomeSignal): void {
  const record = projectionWakeIntentEnqueueOutcomeMetricRecord(event);
  projectionWakeIntentEnqueueOutcomeCounter.add(1, record.attributes);
}

export function projectionInterestIndexLookupMetricRecord(
  event: ProjectionInterestIndexLookupSignal,
): Readonly<{ attributes: Attributes; durationMs: number }> {
  return {
    durationMs: Math.max(0, Math.round(event.durationMs)),
    attributes: {
      source_context: boundedMetricLabel(event.sourceContextName),
      target_context: boundedMetricLabel(event.targetContextName),
      projection: boundedMetricLabel(event.projectionName),
      priority_lane: boundedMetricLabel(event.priorityLane),
      outcome: boundedMetricLabel(event.outcome),
    },
  };
}

export function recordProjectionInterestIndexLookup(event: ProjectionInterestIndexLookupSignal): void {
  const record = projectionInterestIndexLookupMetricRecord(event);
  projectionInterestIndexLookupCounter.add(1, record.attributes);
  projectionInterestIndexLookupDuration.record(record.durationMs, record.attributes);
}

export function recordProjectionWakeIntentOutcome(event: ProjectionWakeIntentOutcomeSignal): void {
  const outcome = boundedMetricLabel(event.outcome);
  const priorityLane = boundedMetricLabel(event.priorityLane);
  const origin = boundedMetricLabel(event.origin);

  // Attempts-exhausted is a supplemental alerting marker emitted alongside
  // the same pass's retry outcome; keep it off the intent totals and the
  // queue-age histogram so dispositions are counted exactly once.
  if (event.outcome === "attempts-exhausted") {
    projectionWakeIntentAttemptsExhaustedCounter.add(1, {
      priority_lane: priorityLane,
      origin,
      target_context: boundedMetricLabel(event.targetContextName),
      projection: boundedMetricLabel(event.projectionName),
    });
    return;
  }

  projectionWakeIntentCounter.add(1, {
    outcome,
    priority_lane: priorityLane,
    origin,
    target_context: boundedMetricLabel(event.targetContextName),
    projection: boundedMetricLabel(event.projectionName),
    requeued: event.requeued === true,
  });
  projectionWakeIntentQueueAge.record(Math.max(0, event.queueAgeMs), {
    priority_lane: priorityLane,
    origin,
    outcome,
  });
  if (
    typeof event.processingDurationMs === "number" &&
    Number.isFinite(event.processingDurationMs) &&
    event.processingDurationMs >= 0
  ) {
    projectionWakeIntentProcessingDuration.record(event.processingDurationMs, {
      priority_lane: priorityLane,
      outcome,
    });
  }
}

export function recordUcpSignedWriteRejected(
  event: Readonly<{
    transport: string;
    operation: string;
    reason: string;
  }>,
): void {
  ucpSignedWriteRejectedCounter.add(1, {
    transport: boundedMetricLabel(event.transport),
    operation: boundedMetricLabel(event.operation),
    reason: normalizeReason(event.reason),
  });
}

export function recordUcpSignatureVerificationFailed(
  event: Readonly<{
    transport: string;
    operation: string;
    reason: string;
  }>,
): void {
  ucpSignatureVerificationFailedCounter.add(1, {
    transport: boundedMetricLabel(event.transport),
    operation: boundedMetricLabel(event.operation),
    reason: normalizeReason(event.reason),
  });
}

export function recordUcpIdempotencyReplayed(
  event: Readonly<{
    transport: string;
    operation: string;
  }>,
): void {
  ucpIdempotencyCounter.add(1, {
    transport: boundedMetricLabel(event.transport),
    operation: boundedMetricLabel(event.operation),
    result: "replayed",
  });
}

export function recordUcpIdempotencyConflict(
  event: Readonly<{
    transport: string;
    operation: string;
  }>,
): void {
  ucpIdempotencyCounter.add(1, {
    transport: boundedMetricLabel(event.transport),
    operation: boundedMetricLabel(event.operation),
    result: "conflict",
  });
}

export function publicPresenceWaitlistAnalyticsAttributes(event: PublicPresenceWaitlistAnalyticsSignal): Attributes {
  return {
    context: "public-presence",
    event: boundedMetricLabel(event.event),
    section: boundedMetricLabel(event.section),
    target: boundedMetricLabel(event.target),
    field: boundedMetricLabel(event.field),
    role: boundedMetricLabel(event.role),
    interest: boundedMetricLabel(event.interest),
    variant: boundedMetricLabel(event.variant),
    status: boundedMetricLabel(event.status),
  };
}

export function recordPublicPresenceWaitlistAnalytics(event: PublicPresenceWaitlistAnalyticsSignal): void {
  publicPresenceWaitlistEventCounter.add(1, publicPresenceWaitlistAnalyticsAttributes(event));
}

export function itemDetailRailAnalyticsAttributes(event: ItemDetailRailAnalyticsSignal): Attributes {
  return {
    context: "marketplace",
    event: boundedMetricLabel(event.event),
    intent: boundedMetricLabel(event.intent),
    workflow: boundedMetricLabel(event.workflow),
    selection: boundedMetricLabel(event.selection),
    topic: boundedMetricLabel(event.topic),
    outcome: boundedMetricLabel(event.outcome),
    gate: boundedMetricLabel(event.gate),
    viewer: boundedMetricLabel(event.viewer),
    surface: boundedMetricLabel(event.surface),
  };
}

export function recordItemDetailRailAnalytics(event: ItemDetailRailAnalyticsSignal): void {
  itemDetailRailEventCounter.add(1, itemDetailRailAnalyticsAttributes(event));
}

export function sanitizeLogFields(fields: LogFields): LogFields {
  return sanitizeFields(fields, new Set());
}

/** `within` holds the values this one is nested in. */
function sanitizeFields(fields: LogFields, within: Set<object>): LogFields {
  within.add(fields);
  try {
    return Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [
        key,
        SENSITIVE_FIELD_RE.test(key) ? "[redacted]" : sanitizeValue(value, within),
      ]),
    );
  } finally {
    within.delete(fields);
  }
}

export function normalizeTraceCorrelationId(value: unknown): string {
  if (typeof value === "string" && TRACE_ID_RE.test(value)) {
    return value;
  }

  const activeTraceId = trace.getSpanContext(context.active())?.traceId;
  return typeof activeTraceId === "string" && TRACE_ID_RE.test(activeTraceId) ? activeTraceId : "unknown";
}

export function classifyDiscoverySearchRetrievalFailure(error: unknown): Readonly<{
  errorClass: string;
  sqlstateCategory: string;
}> {
  const candidate = error && typeof error === "object" ? error : undefined;
  const name = candidate && "name" in candidate && typeof candidate.name === "string" ? candidate.name : "";
  const severity =
    candidate && "severity" in candidate && typeof candidate.severity === "string" ? candidate.severity : undefined;
  const constructorName = candidate?.constructor?.name;
  const isPostgresServerError = constructorName === "DatabaseError" || (name === "error" && severity !== undefined);
  const code =
    candidate && "code" in candidate && typeof candidate.code === "string" ? candidate.code.toUpperCase() : "";
  return {
    errorClass: isPostgresServerError ? "DatabaseError" : DISCOVERY_SEARCH_ERROR_CLASSES.has(name) ? name : "unknown",
    sqlstateCategory: isPostgresServerError && /^[0-9A-Z]{5}$/.test(code) ? code.slice(0, 2) : "unknown",
  };
}

export function recordDiscoverySearchRetrievalFailure(event: DiscoverySearchRetrievalFailureSignal): void {
  getObservabilityRuntime().logger.error(
    "Discovery search retrieval failed.",
    discoverySearchRetrievalFailureFields(event),
  );
}

export function discoverySearchRetrievalFailureFields(event: DiscoverySearchRetrievalFailureSignal): LogFields {
  const classified = classifyDiscoverySearchRetrievalFailure(event.error);
  return {
    type: "discovery.search.retrieval",
    operation: "discovery.search.retrieval",
    resource: "discovery.search.retrieval",
    correlationId: normalizeTraceCorrelationId(event.correlationId),
    errorClass: classified.errorClass,
    sqlstateCategory: classified.sqlstateCategory,
  };
}

async function observeOperation<T>(
  options: Readonly<{
    name: string;
    attributes: Attributes;
    counter: Counter;
    duration: Histogram;
    work: () => Promise<T>;
  }>,
): Promise<T> {
  const startedAt = performance.now();
  return tracer.startActiveSpan(options.name, { attributes: options.attributes }, async (span) => {
    try {
      const result = await options.work();
      options.counter.add(1, { ...options.attributes, status: "ok" });
      return result;
    } catch (error) {
      span.recordException(normalizeError(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      options.counter.add(1, { ...options.attributes, status: "error" });
      throw error;
    } finally {
      options.duration.record(performance.now() - startedAt, options.attributes);
      span.end();
    }
  });
}

const headersGetter = {
  keys(carrier: Headers): string[] {
    return [...carrier.keys()];
  },
  get(carrier: Headers, key: string): string | undefined {
    return carrier.get(key) ?? undefined;
  },
};

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseLogLevel(value: string | undefined): LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error" ? value : "info";
}

function parsePositiveInteger(value: string | undefined, defaultValue: number, maxValue: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return defaultValue;
  }

  return Math.min(parsed, maxValue);
}

function parseNonNegativeInteger(value: string | undefined, defaultValue: number, maxValue: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return defaultValue;
  }

  return Math.min(parsed, maxValue);
}

function parseResourceAttributes(value: string | undefined): Readonly<Record<string, string>> {
  if (!value?.trim()) {
    return {};
  }

  return Object.fromEntries(
    value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        const separatorIndex = entry.indexOf("=");
        if (separatorIndex <= 0) {
          return [];
        }
        return [[entry.slice(0, separatorIndex).trim(), entry.slice(separatorIndex + 1).trim()]];
      }),
  );
}

export function parseOtlpHeaders(value: string | undefined): Readonly<Record<string, string>> {
  if (!value?.trim()) {
    return {};
  }

  return Object.fromEntries(
    value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        const separatorIndex = entry.indexOf("=");
        if (separatorIndex <= 0) {
          return [];
        }

        const name = entry.slice(0, separatorIndex).trim();
        if (!HEADER_NAME_RE.test(name)) {
          return [];
        }

        return [[name, decodeOtlpHeaderValue(entry.slice(separatorIndex + 1).trim())]];
      }),
  );
}

function decodeOtlpHeaderValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function trimTrailingSlash(value: string | undefined): string {
  return (value ?? DEFAULT_OTLP_ENDPOINT).replace(/\/+$/, "");
}

function applyOtelEnvironmentDefaults(config: ObservabilityConfig): void {
  process.env.OTEL_TRACES_SAMPLER ??= config.tracesSampler;
  if (config.tracesSamplerArg) {
    process.env.OTEL_TRACES_SAMPLER_ARG ??= config.tracesSamplerArg;
  }
}

let preparedLogDirectory: string | undefined;

function writeLogFile(logFilePath: string | undefined, line: string): void {
  if (!logFilePath) {
    return;
  }

  try {
    const directory = dirname(logFilePath);
    if (preparedLogDirectory !== directory) {
      mkdirSync(directory, { recursive: true });
      preparedLogDirectory = directory;
    }
    appendFileSync(logFilePath, `${line}\n`, "utf8");
  } catch {
    // Logging must never disrupt request handling. The folder may be gone, so the next line makes it again.
    preparedLogDirectory = undefined;
  }
}

type StructuredLogExportTask = Readonly<{
  entry: LogFields;
  timestamp: string;
}>;

type StructuredLogExporter = Readonly<{
  add: (entry: LogFields) => void;
  flush: () => Promise<void>;
}>;

/** The exporters that hold lines, so that shutdown delivers the lines of every logger. */
const logExportersHoldingLines = new Set<StructuredLogExporter>();

async function flushLogExports(): Promise<void> {
  await Promise.all([...logExportersHoldingLines].map((exporter) => exporter.flush()));
}

/**
 * Sends the lines of each interval in one request. At most `logExportQueueSize` lines wait and at most
 * `logExportMaxInFlight` requests of that many lines are under way, so a collector that refuses or answers
 * nothing costs a bounded amount of memory. A line that is not delivered is counted, never sent again.
 */
function createStructuredLogExporter(config: ObservabilityConfig): StructuredLogExporter {
  if (!config.enabled || !config.otlpEndpoint || typeof fetch !== "function") {
    return { add: () => undefined, flush: async () => undefined };
  }

  const capacity = Math.max(config.logExportQueueSize, 1);
  const underWay = new Set<Promise<void>>();
  let waiting: StructuredLogExportTask[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = () => {
    clearTimeout(timer);
    timer = undefined;
    process.off("beforeExit", send);
    if (waiting.length === 0 || underWay.size >= config.logExportMaxInFlight) {
      return;
    }

    const batch = waiting;
    waiting = [];
    const sending: Promise<void> = sendStructuredLogs(config, batch).then((outcome) => {
      if (outcome !== "delivered") {
        logExportDroppedCounter.add(batch.length, { reason: outcome });
      }
      underWay.delete(sending);
      if (waiting.length === 0 && underWay.size === 0) {
        logExportersHoldingLines.delete(exporter);
      }
      sendOrWait();
    });
    underWay.add(sending);
  };
  const sendOrWait = () => {
    if (waiting.length >= capacity) {
      send();
    } else if (waiting.length > 0 && timer === undefined) {
      timer = setTimeout(send, LOG_EXPORT_INTERVAL_MS);
      // A process with nothing else to do ends at once, after its last lines are sent.
      timer.unref?.();
      process.once("beforeExit", send);
    }
  };

  const exporter: StructuredLogExporter = {
    add: (entry) => {
      if (waiting.length >= capacity) {
        logExportDroppedCounter.add(1, { reason: "queue_full" });
        return;
      }

      waiting.push({
        entry,
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : new Date().toISOString(),
      });
      logExportersHoldingLines.add(exporter);
      // An error can be the last line of a process that is about to exit.
      if (entry.level === "error") {
        send();
      } else {
        sendOrWait();
      }
    },
    flush: async () => {
      while (waiting.length > 0 || underWay.size > 0) {
        send();
        await Promise.race(underWay);
      }
    },
  };
  return exporter;
}

async function warnIfCollectorUnavailable(config: ObservabilityConfig, logger: Logger): Promise<void> {
  if (!config.otlpEndpoint || typeof fetch !== "function") {
    return;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 500);
    try {
      await fetch(config.otlpEndpoint, {
        method: "GET",
        headers: config.otlpHeaders,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    logger.warn("OpenTelemetry Collector is unavailable; telemetry export is best effort.", {
      type: "observability.collector_unavailable",
      otlpEndpoint: config.otlpEndpoint,
      error,
    });
  }
}

/** `rejected` is an answer that is not a success, `failed` no answer within the time allowed. */
async function sendStructuredLogs(
  config: ObservabilityConfig,
  tasks: readonly StructuredLogExportTask[],
): Promise<"delivered" | "rejected" | "failed"> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), LOG_EXPORT_TIMEOUT_MS);

  try {
    const response = await fetch(`${trimTrailingSlash(config.otlpEndpoint)}/v1/logs`, {
      method: "POST",
      headers: {
        ...config.otlpHeaders,
        "content-type": "application/json",
      },
      body: JSON.stringify(otlpLogPayload(config, tasks)),
      signal: controller.signal,
    });
    return response.ok ? "delivered" : "rejected";
  } catch {
    // Structured logging is best effort; application work must not wait on telemetry.
    return "failed";
  } finally {
    clearTimeout(timeout);
  }
}

function otlpLogPayload(config: ObservabilityConfig, tasks: readonly StructuredLogExportTask[]) {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: objectToOtlpAttributes({
            "service.name": config.serviceName,
            "deployment.environment": config.deploymentEnvironment,
            ...(config.serviceVersion ? { "service.version": config.serviceVersion } : {}),
            ...config.resourceAttributes,
          }),
        },
        scopeLogs: [
          {
            scope: {
              name: "@chase-sets/observability",
            },
            logRecords: tasks.map(({ entry, timestamp }) => {
              const level = typeof entry.level === "string" ? entry.level : "info";
              const timeUnixNano = isoToUnixNano(timestamp);
              return {
                timeUnixNano,
                observedTimeUnixNano: timeUnixNano,
                severityNumber: otlpSeverityNumber(level),
                severityText: level.toUpperCase(),
                body: {
                  stringValue: JSON.stringify(entry),
                },
                traceId: typeof entry.traceId === "string" ? entry.traceId : undefined,
                spanId: typeof entry.spanId === "string" ? entry.spanId : undefined,
                attributes: objectToOtlpAttributes(entry),
              };
            }),
          },
        ],
      },
    ],
  };
}

function isoToUnixNano(value: string): string {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) {
    return `${BigInt(Date.now()) * 1000000n}`;
  }

  return `${BigInt(millis) * 1000000n}`;
}

function otlpSeverityNumber(level: string): number {
  switch (level) {
    case "debug":
      return 5;
    case "warn":
      return 13;
    case "error":
      return 17;
    default:
      return 9;
  }
}

function objectToOtlpAttributes(fields: LogFields): ReadonlyArray<{
  key: string;
  value: ReturnType<typeof unknownToOtlpValue>;
}> {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({
      key,
      value: unknownToOtlpValue(value),
    }));
}

function unknownToOtlpValue(value: unknown) {
  if (typeof value === "string") {
    return { stringValue: value };
  }

  if (typeof value === "boolean") {
    return { boolValue: value };
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return Number.isSafeInteger(value) ? { intValue: `${value}` } : { doubleValue: value };
  }

  return { stringValue: JSON.stringify(value) };
}

function toStatusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

function normalizeReason(reason: string): string {
  return (
    reason
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "unknown"
  );
}

function boundedCountLabel(count: number): number {
  return Number.isFinite(count) ? Math.min(Math.max(Math.trunc(count), 0), MAX_COUNT_LABEL) : 0;
}

function boundedMetricLabel(value: string | null | undefined): string {
  const text = value?.trim();
  if (!text) {
    return "none";
  }

  const normalized = text.replace(/[^a-zA-Z0-9_.-]+/g, "_").slice(0, 80);
  return normalized || "other";
}

function boundedRouteTemplateLabel(value: string | null | undefined): string {
  const text = value?.trim();
  if (!text) {
    return "none";
  }

  const template = text
    .split("/")
    .map((part) => {
      if (!part || part.startsWith(":")) {
        return part;
      }
      if (/^[a-z]{2,12}_[A-Za-z0-9]+$/.test(part) || /^[0-9A-Fa-f-]{12,}$/.test(part)) {
        return ":id";
      }
      return part;
    })
    .join("/");
  const normalized = template.replace(/[^a-zA-Z0-9_./:-]+/g, "_").slice(0, 160);
  return normalized || "other";
}

function boundedRouteIdLabel(value: string | null | undefined): string {
  const text = value?.trim();
  if (!text) {
    return "none";
  }

  return boundedMetricLabel(text.replace(/\b(?:account|acct|cart|crt|chk|usr|user)_[0-9A-Za-z_.:-]+\b/g, ":id"));
}

function coerceMetricNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return 0;
  }
  return parsed;
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function errorToFields(error: unknown): LogFields {
  const normalized = normalizeError(error);
  return {
    name: normalized.name,
    message: normalized.message,
  };
}

function sanitizeValue(value: unknown, within: Set<object>): unknown {
  if (value instanceof Error) {
    return errorToFields(value);
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value !== "object" || value === null) {
    return value;
  }

  if (within.has(value)) {
    return "[circular]";
  }

  if (within.size >= MAX_LOG_FIELD_DEPTH) {
    return "[truncated]";
  }

  if (Array.isArray(value)) {
    within.add(value);
    try {
      return value.map((item) => sanitizeValue(item, within));
    } finally {
      within.delete(value);
    }
  }

  return sanitizeFields(value as LogFields, within);
}
