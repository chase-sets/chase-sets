import type {
  BcApiModule,
  BcEventSubscription,
  BcProjectionGroup,
  BcProjectionHandlerSet,
  BcSubscriptionHandlerKind,
} from "@chase-sets/bounded-context-module";
import {
  isProjectionTransactionBudgetExceededError,
  isTransientProjectionError,
  ZERO_GLOBAL_POSITION,
  toTransportEvent,
  getEventCommitMetadata,
  runWithEventCommitMetadata,
} from "@chase-sets/event-core";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { compareGlobalPosition, EVENT_STORE_READ_PAGE_SIZE_MAX } from "@chase-sets/event-core/storage";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type {
  ProjectionBlockedStream,
  ProjectionPoisonEvent,
  ProjectionRunContext,
  ProjectorHandler,
  ProjectorRunResult,
} from "@chase-sets/event-core/projector";
import type { GlobalPosition } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  EVENT_STORE_CATCH_UP_PAGE_SIZE,
  eventStoreCatchUpPageSize,
  isPgRetryableTransientError,
  runInProjectionCascadeContext,
  type PgTransactionalPool,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import {
  runInProjectionDbContext,
  withProjectionTransaction as runProjectionTransaction,
} from "./projection-transactions";
import {
  advanceActiveProjectionGeneration,
  applyLagMetrics,
  areSubscribedReceiptEventsApplied,
  calculateOutstandingEventCount,
  claimSubscriptionApplication,
  clearCascadeProgress,
  compactSubscriptionApplicationLedger,
  createCheckpointKey,
  createDbProjectionCascadeController,
  deleteSubscriptionCheckpoint,
  deriveSubscriptionReplayState,
  estimateApplicableLag,
  hasProjectionAppliedEvent,
  isGlobalPositionGreater,
  loadProjectionBlockedStream,
  loadProjectionErrorSummary,
  loadSubscriptionApplicationAgeMs,
  loadSubscriptionApplicationStatuses,
  loadSubscriptionCheckpoint,
  loadSubscriptionCheckpointRecoveryState,
  loadSubscriptionRecoveryState,
  markProjectionBlockedStreamBlocked,
  markProjectionBlockedStreamRetrying,
  readSharedSourceHeadGlobalPosition,
  readSourceHeadGlobalPosition,
  readReceiptApplicationOutputs,
  readOutputApplicationStatus,
  type SubscriptionReceiptApplicationOutputs,
  type SubscriptionOutputApplicationStatus,
  recordProjectionDeferredBlockedStreamEvent,
  recordProjectionPoisonEvent,
  recordSubscriptionApplicationCompleted as completeSubscriptionApplication,
  recordSubscriptionApplicationFailure,
  refreshSubscriptionStatus,
  resolveProjectionBlockedStream,
  restoreZeroSubscriptionRecoveryMarker,
  saveSubscriptionCheckpoint,
  subscriptionCheckpointsRequireRecoverySql,
  writeZeroSubscriptionRecoveryMarker,
} from "./subscription-store";

export { subscriptionCheckpointsRequireRecoverySql };

export type SubscriptionReplayState = "idle" | "behind" | "running" | "caught-up" | "degraded" | "error";

export type ContextSubscriptionStatus = Readonly<{
  checkpointKey: string;
  subscriptionName: string;
  handlerKind?: BcSubscriptionHandlerKind;
  projectionName: string;
  sourceContextName: string;
  targetContextName: string;
  subscriptionVersion: number;
  initialized: boolean;
  recoveryRequired?: boolean;
  lastGlobalPosition: GlobalPosition;
  sourceHeadGlobalPosition: GlobalPosition;
  sourceLagEventCount?: string;
  applicableLagEstimate?: string | null;
  outstandingEventCount: string;
  processedEvents: number;
  state: SubscriptionReplayState;
  lastError: string | null;
  blockedStreamCount: number;
  poisonEventCount: number;
  updatedAt: string;
}>;

/** What a subscription has not applied, read from its databases and not from this process's own runs. */
export type SubscriptionBacklog = Readonly<{
  blockedStreamCount: number;
  /** Events of the subscription's own types after its checkpoint. Null when the source could not be read. */
  unappliedEventCount: string | null;
}>;

export type ProjectionBlockedStreamDetails = Readonly<{
  projectionKey: string;
  blockedStreams: readonly ProjectionBlockedStream[];
  poisonEvents: readonly ProjectionPoisonEvent[];
}>;

export type ProjectionStreamRetryResult = Readonly<{
  projectionKey: string;
  streamId: string;
  state: "resolved" | "still-blocked" | "already-resolved";
  inspectedEvents: number;
  appliedEvents: number;
  errorMessage: string | null;
}>;

export type SubscriptionLedgerMetrics = Readonly<{
  projectionKey: string;
  targetContextName: string;
  appliedRows: string;
  startedRows: string;
  poisonRows: string;
  transientRows: string;
  oldestStartedAt: string | null;
}>;

const IDLE_CHECKPOINT_FAST_FORWARD_MIN_GAP = 100n;
const IDLE_CHECKPOINT_FAST_FORWARD_HEARTBEAT_MS = 60_000;
const REACTION_CHECKPOINT_BATCH_SIZE = 1;

/**
 * Default budget for the single-event transaction-budget watchdog: how long one
 * event may stay stuck failing its projection transaction (measured from its
 * durable first-claim time) before it is quarantined as poison so the checkpoint
 * can advance. Only applies to events that fail with a *deterministic*
 * transaction-budget overrun on the smallest checkpoint unit — a healthy
 * transient blip (serialization/lock contention) is never quarantined. Generous
 * by default so genuine transients recover; a projection whose per-event work can
 * never fit its budget still makes forward progress instead of stalling forever.
 *
 * With the bounded/resumable cascade below as the primary path, well-behaved
 * fan-out events never reach this budget; the watchdog remains the backstop for
 * any event that still somehow exceeds it. The default is comfortably larger than
 * a single transaction budget so a legit slow-but-fitting event that overruns once
 * (a GC pause, a one-off lock wait) is retried, not quarantined; only an event
 * that keeps overrunning is parked. Lower it per subscription for a faster drain.
 */
const DEFAULT_PROJECTION_TRANSACTION_BUDGET_ESCALATION_MS = 300_000;

function normalizeTransactionBudgetEscalationMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_PROJECTION_TRANSACTION_BUDGET_ESCALATION_MS;
  }

  return Math.floor(value);
}

/**
 * Default per-pass cascade refresh budget: the maximum number of dependent rows a
 * single event may refresh in one transaction before the runtime commits the chunk,
 * pins the source checkpoint, and resumes the same event on the next pass. Keeps a
 * fan-out-heavy structural event well inside its transaction budget while draining
 * incrementally. This is the primary path for cascade events; tune per subscription
 * via `projectionCascadeChunkSize`.
 */
const DEFAULT_PROJECTION_CASCADE_CHUNK_SIZE = 500;

function normalizeCascadeChunkSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) {
    return DEFAULT_PROJECTION_CASCADE_CHUNK_SIZE;
  }

  return Math.floor(value);
}

export type ContextSubscriptionRunner = Readonly<{
  subscriptionName: string;
  handlerKind?: BcSubscriptionHandlerKind;
  projectionName: string;
  sourceContextName: string;
  targetContextName: string;
  subscriptionVersion: number;
  checkpointKey: string;
  handlers?: Readonly<Record<string, ProjectorHandler | undefined>>;
  inlineApply?: boolean;
  errorPolicy?: NonNullable<BcEventSubscription["errorPolicy"]>;
  checkpointBatchSize?: number;
  projectionCascadeChunkSize?: number;
  projectionTransactionTimeoutMs?: number;
  projectionStatementTimeoutMs?: number;
  eventTypes?: readonly string[];
  streamPrefixes?: readonly string[];
  order: number;
  /** Applied only by the native projection host; runOnce, retryBlockedStream and reset refuse. */
  nativeHost?: boolean;
  runOnce: (context?: ProjectionRunContext) => Promise<ProjectorRunResult>;
  getStatus: () => ContextSubscriptionStatus;
  /**
   * Reading the source head takes the source's exclusive append fence. A caller that compares the
   * checkpoint with a position of its own turns that read off: the answer then says nothing new about
   * the head, the lag or whether the subscription is caught up, and `getStatus` keeps what it had.
   */
  refreshStatus: (options?: Readonly<{ sourceHead?: boolean }>) => Promise<ContextSubscriptionStatus>;
  getSourcePool?: () => PgTransactionalPool;
  /** A recent source head shared by every subscription of the source; see readSharedSourceHeadGlobalPosition. */
  readSharedSourceHead?: () => Promise<GlobalPosition>;
  /** Unlike refreshStatus, counts only events this subscription handles, so other traffic never reads as backlog. */
  readBacklog?: () => Promise<SubscriptionBacklog>;
  areReceiptEventsApplied?: (eventIds: readonly string[]) => Promise<boolean>;
  readReceiptApplicationOutputs?: (eventIds: readonly string[]) => Promise<SubscriptionReceiptApplicationOutputs>;
  readOutputApplicationStatus?: (positions: readonly string[]) => Promise<SubscriptionOutputApplicationStatus>;
  reset: (context?: ProjectionRunContext, options?: SubscriptionResetOptions) => Promise<void>;
  retryBlockedStream: (streamId: string, context?: ProjectionRunContext) => Promise<ProjectionStreamRetryResult>;
}>;

type SubscriptionResetOptions = Readonly<{
  db?: PgQueryable;
}>;

type ProjectionRunContextWithSourceHeadCache = ProjectionRunContext &
  Readonly<{
    sourceHeadGlobalPositionCache?: Map<string, Promise<GlobalPosition>>;
  }>;

function projectionRunContextForSubscription(
  subscription: Pick<BcEventSubscription, "projectionStatementTimeoutMs" | "projectionTransactionTimeoutMs">,
  context: ProjectionRunContext | undefined,
): ProjectionRunContext | undefined {
  if (
    subscription.projectionTransactionTimeoutMs === undefined &&
    subscription.projectionStatementTimeoutMs === undefined
  ) {
    return context;
  }

  return {
    ...context,
    ...(subscription.projectionTransactionTimeoutMs !== undefined
      ? { transactionTimeoutMs: subscription.projectionTransactionTimeoutMs }
      : {}),
    ...(subscription.projectionStatementTimeoutMs !== undefined
      ? { statementTimeoutMs: subscription.projectionStatementTimeoutMs }
      : {}),
  };
}

function isTransientSubscriptionApplyError(
  error: unknown,
  errorPolicy: BcEventSubscription["errorPolicy"] | undefined,
): boolean {
  return (
    errorPolicy === "global-strict" ||
    isTransientProjectionError(error) ||
    isPgRetryableTransientError(error) ||
    isRetryableEventStoreAppendFailure(error)
  );
}

function isRetryableEventStoreAppendFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const candidate = error as Readonly<{
    code?: unknown;
    details?: unknown;
    message?: unknown;
  }>;
  if (candidate.message === "Failed to append events to Postgres event store.") {
    return true;
  }

  if (
    candidate.code !== "concurrency_conflict" ||
    typeof candidate.details !== "object" ||
    candidate.details === null
  ) {
    return false;
  }

  const postgresCode = (candidate.details as Readonly<{ postgresCode?: unknown }>).postgresCode;
  return typeof postgresCode === "string" && isPgRetryableTransientError({ code: postgresCode });
}

export type MountedContextRuntimeEntry = Readonly<{
  contextName: string;
  mountRole?: "active" | "source-only";
  module: BcApiModule;
  services: unknown;
  pool: PgTransactionalPool;
  notificationWaiterPool?: PgTransactionalPool;
  projectionHandlerSets: readonly BcProjectionHandlerSet[];
}>;

export type ContextProcessSet = Readonly<{
  subscriptionRunners?: readonly ContextSubscriptionRunner[];
}>;

export function sortSubscriptionRunners(
  runners: readonly ContextSubscriptionRunner[],
): readonly ContextSubscriptionRunner[] {
  return [...runners].sort((left, right) => {
    if (left.order !== right.order) {
      return left.order - right.order;
    }

    if (left.sourceContextName !== right.sourceContextName) {
      return left.sourceContextName.localeCompare(right.sourceContextName);
    }

    if (left.targetContextName !== right.targetContextName) {
      return left.targetContextName.localeCompare(right.targetContextName);
    }

    if (left.projectionName !== right.projectionName) {
      return left.projectionName.localeCompare(right.projectionName);
    }

    if (left.subscriptionVersion !== right.subscriptionVersion) {
      return left.subscriptionVersion - right.subscriptionVersion;
    }

    return left.subscriptionName.localeCompare(right.subscriptionName);
  });
}

function matchesSubscriptionEvent(
  event: Readonly<ReturnType<typeof toTransportEvent>>,
  subscription: Pick<BcEventSubscription, "eventTypes" | "streamPrefixes">,
): boolean {
  const matchesType = !subscription.eventTypes || subscription.eventTypes.includes(event.type);
  const matchesStreamPrefix =
    !subscription.streamPrefixes || subscription.streamPrefixes.some((prefix) => event.streamId.startsWith(prefix));

  return matchesType && matchesStreamPrefix;
}

type SubscriptionTransportEvent = Readonly<ReturnType<typeof toTransportEvent>>;

type SubscriptionBatchProgress = {
  lastGlobalPosition: GlobalPosition;
  lastCheckpointedGlobalPosition: GlobalPosition;
  eventsSinceCheckpoint: number;
  processed: number;
  cascadeInProgress: boolean;
};

class BatchEventApplyError extends Error {
  readonly eventId: string;
  readonly originalError: unknown;

  constructor(eventId: string, error: unknown) {
    super(error instanceof Error ? error.message : String(error));
    this.name = "BatchEventApplyError";
    this.eventId = eventId;
    this.originalError = error;
  }
}

class BatchCascadeNeedsOwnTransaction extends Error {}

/** A TypeScript runner was asked to apply, retry or reset a group only the native host applies. */
export class NativeHostSubscriptionError extends Error {
  constructor(checkpointKey: string) {
    super(`Subscription '${checkpointKey}' is applied only by the native projection host.`);
    this.name = "NativeHostSubscriptionError";
  }
}

function leaseFencingToken(context: ProjectionRunContext | undefined): string | null {
  return context?.fencingToken && /^\d+$/.test(context.fencingToken) ? context.fencingToken : null;
}

async function loadProjectionBlockedStreamsForBatch(
  db: PgQueryable,
  projectionKey: string,
  streamIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const uniqueStreamIds = [...new Set(streamIds)];
  if (uniqueStreamIds.length === 0) {
    return new Set();
  }

  const result = await db.query<Readonly<{ stream_id: string }>>(
    `SELECT stream_id
     FROM event_projection_blocked_streams
     WHERE projection_key = $1
       AND stream_id = ANY($2::text[])
       AND state IN ('blocked', 'retrying')`,
    [projectionKey, uniqueStreamIds],
  );

  return new Set(result.rows.map((row) => row.stream_id));
}

async function claimSubscriptionApplicationsForBatch(
  db: PgQueryable,
  projectionKey: string,
  events: readonly SubscriptionTransportEvent[],
  context?: ProjectionRunContext,
): Promise<ReadonlySet<string>> {
  if (events.length === 0) {
    return new Set();
  }

  const eventIds = events.map((event) => String(event.id));
  const fencingToken = leaseFencingToken(context);
  await db.query(
    `WITH event_input AS (
       SELECT *
       FROM unnest(
         $2::text[],
         $3::text[],
         $4::bigint[],
         $5::bigint[],
         $6::text[]
       ) AS input(event_id, stream_id, stream_version, global_position, event_type)
     )
     INSERT INTO event_subscription_applications (
       projection_key,
       event_id,
       stream_id,
       stream_version,
       global_position,
       event_type,
       status,
       error_message,
       lease_owner_id,
       lease_fencing_token,
       started_at,
       updated_at
     )
     SELECT
       $1,
       event_id,
       stream_id,
       stream_version,
       global_position,
       event_type,
       'started',
       NULL,
       $7,
       $8::bigint,
       now(),
       now()
     FROM event_input
     ON CONFLICT (projection_key, event_id)
     DO NOTHING`,
    [
      projectionKey,
      eventIds,
      events.map((event) => event.streamId),
      events.map((event) => String(event.streamVersion)),
      events.map((event) => event.globalPosition),
      events.map((event) => event.type),
      context?.ownerId ?? null,
      fencingToken,
    ],
  );

  const statusResult = await db.query<Readonly<{ event_id: string; status: string }>>(
    `SELECT event_id, status
     FROM event_subscription_applications
     WHERE projection_key = $1
       AND event_id = ANY($2::text[])
     FOR UPDATE`,
    [projectionKey, eventIds],
  );
  if (statusResult.rows.length !== eventIds.length) {
    throw new Error(`Projection application batch '${projectionKey}' disappeared before it could be claimed.`);
  }

  const alreadyAppliedEventIds = new Set(
    statusResult.rows.flatMap((row) => (row.status === "applied" ? [String(row.event_id)] : [])),
  );
  const claimableEventIds = eventIds.filter((eventId) => !alreadyAppliedEventIds.has(eventId));
  if (claimableEventIds.length === 0) {
    return alreadyAppliedEventIds;
  }

  const updateResult = await db.query(
    `UPDATE event_subscription_applications
     SET status = 'started',
         error_message = NULL,
         lease_owner_id = $3,
         lease_fencing_token = $4::bigint,
         updated_at = now()
     WHERE projection_key = $1
       AND event_id = ANY($2::text[])
       AND status <> 'applied'
       AND (
         $4::bigint IS NULL
         OR lease_fencing_token IS NULL
         OR $4::bigint >= lease_fencing_token
       )`,
    [projectionKey, claimableEventIds, context?.ownerId ?? null, fencingToken],
  );
  if (updateResult.rowCount != null && updateResult.rowCount < claimableEventIds.length) {
    throw new Error(`Projection application batch '${projectionKey}' rejected stale lease fencing token.`);
  }

  return alreadyAppliedEventIds;
}

async function recordSubscriptionApplicationsCompletedForBatch(
  db: PgQueryable,
  projectionKey: string,
  eventIds: readonly string[],
  context?: ProjectionRunContext,
): Promise<void> {
  const uniqueEventIds = [...new Set(eventIds)];
  if (uniqueEventIds.length === 0) {
    return;
  }

  const fencingToken = leaseFencingToken(context);
  const result = await db.query(
    `UPDATE event_subscription_applications
     SET status = 'applied',
         error_message = NULL,
         updated_at = now()
     WHERE projection_key = $1
       AND event_id = ANY($2::text[])
       AND ($3::bigint IS NULL OR lease_fencing_token = $3::bigint)`,
    [projectionKey, uniqueEventIds, fencingToken],
  );
  if (result.rowCount != null && result.rowCount < uniqueEventIds.length) {
    throw new Error(`Projection application batch '${projectionKey}' was not claimed before completion.`);
  }
}

export function createSubscriptionRunner(
  targetContextName: string,
  targetPool: PgTransactionalPool,
  sourcePool: PgTransactionalPool,
  subscription: BcEventSubscription,
): ContextSubscriptionRunner {
  const sourceEventStore = createPostgresEventStore({ pool: sourcePool });
  const subscriptionEventTypes = subscription.eventTypes ?? Object.keys(subscription.handlers).sort();
  // A page is shorter when it can hold large events, unless the subscription sets its own.
  const batchSize = subscription.batchSize ?? eventStoreCatchUpPageSize(subscriptionEventTypes);
  const handlerKind = subscription.handlerKind ?? "projection";
  // The shorter page does not change how often a checkpoint is saved: one is saved after every page.
  const configuredCheckpointBatchSize = Math.max(
    1,
    subscription.checkpointBatchSize ?? subscription.batchSize ?? EVENT_STORE_CATCH_UP_PAGE_SIZE,
  );
  const checkpointBatchSize =
    handlerKind === "reaction"
      ? Math.min(configuredCheckpointBatchSize, REACTION_CHECKPOINT_BATCH_SIZE)
      : configuredCheckpointBatchSize;
  const checkpointKey = createCheckpointKey(subscription);
  const transactionBudgetEscalationMs = normalizeTransactionBudgetEscalationMs(
    subscription.projectionTransactionBudgetEscalationMs,
  );
  const cascadeChunkSize = normalizeCascadeChunkSize(subscription.projectionCascadeChunkSize);
  const batchBoundedCascades =
    handlerKind === "projection" &&
    subscription.checkpointBatchSize !== undefined &&
    checkpointBatchSize > 1 &&
    subscription.projectionCascadeChunkSize !== undefined;
  const nativeHost = subscription.nativeHost === true;
  // A group the native host applies registers no handlers, and so cannot be applied here.
  if (
    nativeHost &&
    (handlerKind !== "projection" ||
      subscription.inlineApply === true ||
      !subscription.eventTypes?.length ||
      Object.keys(subscription.handlers).length > 0)
  )
    throw new Error(`Subscription '${checkpointKey}' for the native projection host must be a handlerless projection.`);
  const refuseNativeHost = () => {
    if (nativeHost) throw new NativeHostSubscriptionError(checkpointKey);
  };
  const withProjectionTransaction: typeof runProjectionTransaction = (pool, context, work, telemetry, control) =>
    runProjectionTransaction(
      pool,
      context,
      (client) => (handlerKind === "reaction" ? runWithEventCommitMetadata(() => work(client)) : work(client)),
      telemetry,
      control,
    );
  const recordSubscriptionApplicationCompleted: typeof completeSubscriptionApplication = (
    db,
    projectionKey,
    eventId,
    status,
    error,
    context,
  ) =>
    completeSubscriptionApplication(
      db,
      projectionKey,
      eventId,
      status,
      error,
      context,
      handlerKind === "reaction"
        ? [...new Set(getEventCommitMetadata().committedEvents.map((event) => String(event.globalPosition)))]
        : null,
    );
  const sourceHistoryReader = (trigger: TransportEvent, client: PgQueryable, context?: ProjectionRunContext) => {
    // Capture the invocation, not a mutable cursor or a caller-selected stream.
    const bound = structuredClone(trigger);
    return async (): Promise<readonly TransportEvent[]> => {
      context?.throwIfLeaseLost?.();
      if (
        !matchesSubscriptionEvent(bound, { ...subscription, eventTypes: subscriptionEventTypes }) ||
        !Number.isSafeInteger(bound.streamVersion) ||
        bound.streamVersion < 1
      ) {
        throw new Error(`Invalid source history trigger '${bound.id}' on '${bound.streamId}'.`);
      }
      const history = await readCompleteStream(
        {
          readStream: async ({ fromVersion = 1, limit = EVENT_STORE_READ_PAGE_SIZE_MAX }) => {
            context?.throwIfLeaseLost?.();
            if (fromVersion > bound.streamVersion) return [];
            const pageLimit = Math.min(limit, EVENT_STORE_READ_PAGE_SIZE_MAX, bound.streamVersion - fromVersion + 1);
            let page;
            try {
              // On a shared pool, read on the open transaction's client, as `sourceProjectionAppliedReader` does.
              page =
                sourcePool === targetPool
                  ? await sourceEventStore.readStreamInTransaction(client, {
                      streamId: bound.streamId,
                      fromVersion,
                      limit: pageLimit,
                    })
                  : await sourceEventStore.readStream({ streamId: bound.streamId, fromVersion, limit: pageLimit });
            } catch (error) {
              if (isPgRetryableTransientError(error)) {
                throw createTransientProjectionError(
                  `Source history unavailable for '${bound.streamId}': ${error instanceof Error ? error.message : String(error)}`,
                );
              }
              throw error;
            }
            context?.throwIfLeaseLost?.();
            if (
              page.length > pageLimit ||
              page.some(
                (event) =>
                  event.streamId !== bound.streamId ||
                  event.tenantId !== bound.tenantId ||
                  !Number.isSafeInteger(event.streamVersion) ||
                  event.streamVersion < 1 ||
                  event.streamVersion > bound.streamVersion ||
                  compareGlobalPosition(event.globalPosition, bound.globalPosition) > 0,
              )
            ) {
              throw new Error(`Invalid source history page for '${bound.streamId}' through '${bound.id}'.`);
            }
            return page;
          },
        },
        { streamId: bound.streamId },
      );
      context?.throwIfLeaseLost?.();
      const last = history.at(-1);
      if (
        !last ||
        history.length !== bound.streamVersion ||
        !isDeepStrictEqual(structuredClone(toTransportEvent(last)), bound)
      ) {
        throw new Error(`Incomplete or contradictory source history for '${bound.streamId}' through '${bound.id}'.`);
      }
      return history
        .map(toTransportEvent)
        .filter((event) => matchesSubscriptionEvent(event, { ...subscription, eventTypes: subscriptionEventTypes }));
    };
  };
  const sourceProjectionAppliedReader = (
    trigger: TransportEvent,
    client: PgQueryable,
    context?: ProjectionRunContext,
  ) => {
    // Bound to the triggering event: a handler asks only about the event it is applying.
    // When the source context shares the target's pool, a second checkout inside the open
    // projection transaction would wait on the backend that transaction holds, which deadlocks a
    // size-1 pool. The check runs on that transaction's client instead; under READ COMMITTED it
    // still sees the source's latest commits.
    const sourceDb: PgQueryable = sourcePool === targetPool ? client : sourcePool;
    const bound = {
      id: String(trigger.id),
      streamId: trigger.streamId,
      globalPosition: String(trigger.globalPosition),
    };
    return async (projectionKey: string): Promise<boolean> => {
      context?.throwIfLeaseLost?.();
      try {
        return await hasProjectionAppliedEvent(sourceDb, projectionKey, bound);
      } catch (error) {
        if (isPgRetryableTransientError(error)) {
          throw createTransientProjectionError(
            `Source projection '${projectionKey}' unavailable for '${bound.id}': ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        throw error;
      }
    };
  };
  const status: {
    checkpointKey: string;
    subscriptionName: string;
    handlerKind: BcSubscriptionHandlerKind;
    projectionName: string;
    sourceContextName: string;
    targetContextName: string;
    subscriptionVersion: number;
    initialized: boolean;
    recoveryRequired: boolean;
    lastGlobalPosition: GlobalPosition;
    sourceHeadGlobalPosition: GlobalPosition;
    outstandingEventCount: string;
    processedEvents: number;
    state: SubscriptionReplayState;
    lastError: string | null;
    blockedStreamCount: number;
    poisonEventCount: number;
    updatedAt: string;
  } = {
    checkpointKey,
    subscriptionName: subscription.subscriptionName,
    handlerKind,
    projectionName: subscription.projectionName,
    sourceContextName: subscription.sourceContextName,
    targetContextName,
    subscriptionVersion: subscription.subscriptionVersion,
    initialized: false,
    recoveryRequired: false,
    lastGlobalPosition: ZERO_GLOBAL_POSITION,
    sourceHeadGlobalPosition: ZERO_GLOBAL_POSITION,
    outstandingEventCount: "0",
    processedEvents: 0,
    state: "idle",
    lastError: null,
    blockedStreamCount: 0,
    poisonEventCount: 0,
    updatedAt: new Date().toISOString(),
  };
  const transactionTelemetry = {
    handlerKind,
    targetContextName,
    sourceContextName: subscription.sourceContextName,
    projectionName: subscription.projectionName,
    subscriptionName: subscription.subscriptionName,
  };
  let lastIdleCheckpointFastForwardAtMs = 0;

  const readSourceHeadForRun = (context: ProjectionRunContext | undefined): Promise<GlobalPosition> => {
    const sourceHeadCache = (context as ProjectionRunContextWithSourceHeadCache | undefined)
      ?.sourceHeadGlobalPositionCache;
    if (!sourceHeadCache) {
      return readSourceHeadGlobalPosition(sourcePool);
    }

    let sourceHead = sourceHeadCache.get(subscription.sourceContextName);
    if (!sourceHead) {
      sourceHead = readSourceHeadGlobalPosition(sourcePool);
      sourceHeadCache.set(subscription.sourceContextName, sourceHead);
    }

    return sourceHead;
  };
  const shouldPersistIdleCheckpointFastForward = (
    fromGlobalPosition: GlobalPosition | null,
    toGlobalPosition: GlobalPosition,
    force = false,
  ): boolean => {
    if (fromGlobalPosition === null) {
      return true;
    }
    const gap = BigInt(toGlobalPosition) - BigInt(fromGlobalPosition);
    if (gap <= 0n) {
      return false;
    }
    if (force || gap >= IDLE_CHECKPOINT_FAST_FORWARD_MIN_GAP) {
      return true;
    }

    return Date.now() - lastIdleCheckpointFastForwardAtMs >= IDLE_CHECKPOINT_FAST_FORWARD_HEARTBEAT_MS;
  };
  const persistIdleCheckpointFastForward = async (
    fromGlobalPosition: GlobalPosition | null,
    toGlobalPosition: GlobalPosition,
    saveCheckpoint: (lastGlobalPosition: GlobalPosition) => Promise<void>,
    force = false,
  ): Promise<boolean> => {
    // Fast-forward only to the event store's fenced, gap-safe source horizon.
    if (!shouldPersistIdleCheckpointFastForward(fromGlobalPosition, toGlobalPosition, force)) {
      return false;
    }

    await saveCheckpoint(toGlobalPosition);
    lastIdleCheckpointFastForwardAtMs = Date.now();
    return true;
  };
  const errorPolicy = subscription.errorPolicy ?? "strict-per-stream";

  return {
    subscriptionName: subscription.subscriptionName,
    handlerKind,
    projectionName: subscription.projectionName,
    sourceContextName: subscription.sourceContextName,
    targetContextName,
    subscriptionVersion: subscription.subscriptionVersion,
    checkpointKey,
    handlers: subscription.handlers,
    inlineApply: subscription.inlineApply === true,
    errorPolicy,
    checkpointBatchSize,
    projectionCascadeChunkSize: subscription.projectionCascadeChunkSize,
    projectionTransactionTimeoutMs: subscription.projectionTransactionTimeoutMs,
    projectionStatementTimeoutMs: subscription.projectionStatementTimeoutMs,
    eventTypes: subscriptionEventTypes,
    streamPrefixes: subscription.streamPrefixes,
    order: subscription.order ?? 0,
    ...(nativeHost ? { nativeHost: true } : {}),
    readReceiptApplicationOutputs: (eventIds) =>
      readReceiptApplicationOutputs(
        sourcePool,
        targetPool,
        checkpointKey,
        eventIds,
        subscriptionEventTypes,
        subscription.streamPrefixes,
      ),
    readOutputApplicationStatus: (positions) =>
      readOutputApplicationStatus(
        sourcePool,
        targetPool,
        checkpointKey,
        positions,
        subscriptionEventTypes,
        subscription.streamPrefixes,
      ),
    getStatus: () => ({ ...status }),
    getSourcePool: () => sourcePool,
    readSharedSourceHead: () => readSharedSourceHeadGlobalPosition(sourcePool),
    readBacklog: async () => {
      // The checkpoint is read first: progress made during these reads can only overstate the backlog.
      const { checkpoint, recoveryRequired } = await loadSubscriptionCheckpointRecoveryState(targetPool, checkpointKey);
      const { blockedStreamCount } = await loadProjectionErrorSummary(targetPool, checkpointKey);
      const unappliedEventCount = await estimateApplicableLag(
        sourcePool,
        recoveryRequired ? ZERO_GLOBAL_POSITION : (checkpoint ?? ZERO_GLOBAL_POSITION),
        subscriptionEventTypes,
        subscription.streamPrefixes,
      );
      return { blockedStreamCount, unappliedEventCount };
    },
    refreshStatus: async ({ sourceHead = true } = {}) => {
      const recoveryState = await loadSubscriptionRecoveryState(targetPool, checkpointKey);
      const storedCheckpoint = recoveryState.recoveryRequired ? null : recoveryState.checkpoint;
      const checkpoint = storedCheckpoint ?? ZERO_GLOBAL_POSITION;
      const errorSummary = await loadProjectionErrorSummary(targetPool, checkpointKey);
      const sourceHeadGlobalPosition = sourceHead
        ? await readSourceHeadGlobalPosition(sourcePool)
        : status.sourceHeadGlobalPosition;
      const refreshedStatus = {
        ...status,
        initialized: storedCheckpoint !== null,
        recoveryRequired: recoveryState.recoveryRequired,
        lastGlobalPosition: checkpoint,
        sourceHeadGlobalPosition,
        outstandingEventCount: calculateOutstandingEventCount(checkpoint, sourceHeadGlobalPosition),
        blockedStreamCount: errorSummary.blockedStreamCount,
        poisonEventCount: errorSummary.poisonEventCount,
        updatedAt: new Date().toISOString(),
      };
      applyLagMetrics(refreshedStatus);
      if (refreshedStatus.state !== "running" && refreshedStatus.state !== "error") {
        refreshedStatus.state = deriveSubscriptionReplayState(checkpoint, sourceHeadGlobalPosition, errorSummary);
      }
      if (sourceHead) Object.assign(status, refreshedStatus);
      return refreshedStatus;
    },
    ...(subscription.inlineApply === true
      ? {
          areReceiptEventsApplied: (eventIds: readonly string[]) =>
            areSubscribedReceiptEventsApplied(
              targetPool,
              checkpointKey,
              eventIds,
              subscriptionEventTypes,
              subscription.streamPrefixes,
            ),
        }
      : {}),
    reset: async (context, options) => {
      refuseNativeHost();
      await deleteSubscriptionCheckpoint(options?.db ?? targetPool, checkpointKey, context);
      status.initialized = false;
      status.recoveryRequired = false;
      status.lastGlobalPosition = ZERO_GLOBAL_POSITION;
      status.sourceHeadGlobalPosition = ZERO_GLOBAL_POSITION;
      status.outstandingEventCount = "0";
      applyLagMetrics(status);
      status.processedEvents = 0;
      status.state = "idle";
      status.lastError = null;
      status.blockedStreamCount = 0;
      status.poisonEventCount = 0;
      status.updatedAt = new Date().toISOString();
    },
    retryBlockedStream: async (streamId, context) => {
      refuseNativeHost();
      const projectionRunContext = projectionRunContextForSubscription(subscription, context);
      context?.throwIfLeaseLost?.();
      const blockedStream = await loadProjectionBlockedStream(targetPool, checkpointKey, streamId);
      if (!blockedStream) {
        await refreshSubscriptionStatus(targetPool, sourcePool, checkpointKey, status);
        return {
          projectionKey: checkpointKey,
          streamId,
          state: "already-resolved",
          inspectedEvents: 0,
          appliedEvents: 0,
          errorMessage: null,
        };
      }

      context?.throwIfLeaseLost?.();
      await markProjectionBlockedStreamRetrying(targetPool, checkpointKey, streamId);

      let fromVersion = blockedStream.firstBlockedStreamVersion;
      let inspectedEvents = 0;
      let appliedEvents = 0;
      let lastInspectedGlobalPosition = ZERO_GLOBAL_POSITION;

      while (true) {
        context?.throwIfLeaseLost?.();
        const storedEvents = await sourceEventStore.readStream({
          // @stream-read-contract infrastructure/bounded-context-runtime/subscription-runner.test.ts
          streamId,
          fromVersion,
          limit: batchSize,
        });

        if (storedEvents.length === 0) {
          break;
        }

        for (const storedEvent of storedEvents) {
          context?.throwIfLeaseLost?.();
          const event = toTransportEvent(storedEvent);
          fromVersion = event.streamVersion + 1;
          inspectedEvents += 1;
          lastInspectedGlobalPosition = event.globalPosition;

          if (!matchesSubscriptionEvent(event, { ...subscription, eventTypes: subscriptionEventTypes })) {
            continue;
          }

          const handler = (subscription.handlers as Readonly<Record<string, ProjectorHandler | undefined>>)[event.type];
          if (!handler) {
            continue;
          }

          try {
            const applicationResult = await withProjectionTransaction(
              targetPool,
              projectionRunContext,
              async (client) => {
                const claimResult = await claimSubscriptionApplication(client, checkpointKey, event, context);
                if (claimResult === "already-applied") {
                  return "already-applied" as const;
                }

                await runInProjectionDbContext(client, () =>
                  handler(event, {
                    db: client,
                    throwIfLeaseLost: context?.throwIfLeaseLost,
                    readSourceStreamHistory: sourceHistoryReader(event, client, context),
                    hasSourceProjectionApplied: sourceProjectionAppliedReader(event, client, context),
                  }),
                );
                context?.throwIfLeaseLost?.();
                await recordSubscriptionApplicationCompleted(
                  client,
                  checkpointKey,
                  String(event.id),
                  "applied",
                  null,
                  context,
                );
                return "applied" as const;
              },
              transactionTelemetry,
            );
            if (applicationResult === "already-applied") {
              appliedEvents += 1;
              continue;
            }
            appliedEvents += 1;
          } catch (error) {
            const failureStatus = isTransientSubscriptionApplyError(error, errorPolicy) ? "transient" : "poison";
            const failureResult = await recordSubscriptionApplicationFailure(
              targetPool,
              checkpointKey,
              event,
              failureStatus,
              error,
              context,
            );
            if (failureResult === "already-applied") {
              appliedEvents += 1;
              continue;
            }

            if (failureStatus === "transient") {
              await markProjectionBlockedStreamBlocked(targetPool, checkpointKey, streamId);
              await refreshSubscriptionStatus(targetPool, sourcePool, checkpointKey, status);

              return {
                projectionKey: checkpointKey,
                streamId,
                state: "still-blocked",
                inspectedEvents,
                appliedEvents,
                errorMessage: error instanceof Error ? error.message : String(error),
              };
            }

            await recordProjectionPoisonEvent(targetPool, {
              projectionKey: checkpointKey,
              projectionName: subscription.projectionName,
              targetContextName,
              sourceContextName: subscription.sourceContextName,
              subscriptionVersion: subscription.subscriptionVersion,
              streamId: event.streamId,
              streamVersion: event.streamVersion,
              eventId: String(event.id),
              eventType: event.type,
              globalPosition: event.globalPosition,
              error,
            });
            await refreshSubscriptionStatus(targetPool, sourcePool, checkpointKey, status);

            return {
              projectionKey: checkpointKey,
              streamId,
              state: "still-blocked",
              inspectedEvents,
              appliedEvents,
              errorMessage: error instanceof Error ? error.message : String(error),
            };
          }
        }

        if (storedEvents.length < batchSize) {
          break;
        }
      }

      const currentBlockedStream = await loadProjectionBlockedStream(targetPool, checkpointKey, streamId);
      if (
        currentBlockedStream &&
        isGlobalPositionGreater(currentBlockedStream.lastSeenGlobalPosition, lastInspectedGlobalPosition)
      ) {
        await markProjectionBlockedStreamBlocked(targetPool, checkpointKey, streamId);
        await refreshSubscriptionStatus(targetPool, sourcePool, checkpointKey, status);
        return {
          projectionKey: checkpointKey,
          streamId,
          state: "still-blocked",
          inspectedEvents,
          appliedEvents,
          errorMessage: "The stream received deferred events during retry. Retry again to apply the new tail.",
        };
      }

      await resolveProjectionBlockedStream(targetPool, checkpointKey, streamId);
      await refreshSubscriptionStatus(targetPool, sourcePool, checkpointKey, status);

      return {
        projectionKey: checkpointKey,
        streamId,
        state: "resolved",
        inspectedEvents,
        appliedEvents,
        errorMessage: null,
      };
    },
    runOnce: async (context) => {
      refuseNativeHost();
      const projectionRunContext = projectionRunContextForSubscription(subscription, context);
      context?.throwIfLeaseLost?.();
      status.state = "running";
      status.lastError = null;
      status.updatedAt = new Date().toISOString();
      let hasPersistedCheckpoint = false;
      const saveLeasedSubscriptionCheckpoint = async (lastGlobalPosition: GlobalPosition) => {
        context?.throwIfLeaseLost?.();
        await saveSubscriptionCheckpoint(targetPool, subscription, lastGlobalPosition, context, { refuseLoss: true });
        hasPersistedCheckpoint = true;
      };

      try {
        const recoveryState = await loadSubscriptionRecoveryState(targetPool, checkpointKey);
        status.recoveryRequired = recoveryState.recoveryRequired;
        hasPersistedCheckpoint = recoveryState.checkpoint !== null && !recoveryState.recoveryRequired;
        status.initialized = hasPersistedCheckpoint;
        if (recoveryState.recoveryRequired) {
          throw new Error(
            `Subscription '${checkpointKey}' recovery requires a committed projection group reset before replay.`,
          );
        }
        if (recoveryState.checkpoint !== null && recoveryState.missingZeroMarker) {
          await restoreZeroSubscriptionRecoveryMarker(targetPool, checkpointKey, context);
        }
        const storedCheckpoint = recoveryState.checkpoint;
        const checkpoint = storedCheckpoint ?? ZERO_GLOBAL_POSITION;
        status.lastGlobalPosition = checkpoint;
        const sourceHeadGlobalPosition = await readSourceHeadForRun(context);
        status.sourceHeadGlobalPosition = sourceHeadGlobalPosition;
        status.outstandingEventCount = calculateOutstandingEventCount(checkpoint, status.sourceHeadGlobalPosition);
        applyLagMetrics(status);

        const storedEvents = await sourceEventStore.readAll({
          afterGlobalPosition: checkpoint,
          eventTypes: subscriptionEventTypes,
          streamPrefixes: subscription.streamPrefixes,
          limit: batchSize,
        });

        if (storedEvents.length === 0) {
          const lastGlobalPosition = isGlobalPositionGreater(checkpoint, sourceHeadGlobalPosition)
            ? checkpoint
            : sourceHeadGlobalPosition;
          await persistIdleCheckpointFastForward(
            storedCheckpoint,
            lastGlobalPosition,
            saveLeasedSubscriptionCheckpoint,
            context?.settleIdleCheckpoints === true,
          );
          const errorSummary = await loadProjectionErrorSummary(targetPool, checkpointKey);
          status.blockedStreamCount = errorSummary.blockedStreamCount;
          status.poisonEventCount = errorSummary.poisonEventCount;
          status.initialized = hasPersistedCheckpoint;
          status.lastGlobalPosition = lastGlobalPosition;
          status.outstandingEventCount = calculateOutstandingEventCount(
            lastGlobalPosition,
            status.sourceHeadGlobalPosition,
          );
          applyLagMetrics(status, status.outstandingEventCount === "0" ? "0" : null);
          status.state = deriveSubscriptionReplayState(
            lastGlobalPosition,
            status.sourceHeadGlobalPosition,
            errorSummary,
          );
          status.updatedAt = new Date().toISOString();

          return {
            processed: 0,
            lastGlobalPosition,
            state: status.state === "behind" ? "running" : status.state,
            blockedStreams: status.blockedStreamCount,
            poisonEvents: status.poisonEventCount,
          };
        }

        // The first checkpoint save writes the marker too, but these events commit before it.
        if (storedCheckpoint === null && recoveryState.missingZeroMarker) {
          await writeZeroSubscriptionRecoveryMarker(targetPool, checkpointKey);
        }

        const initialProgress = (): SubscriptionBatchProgress => ({
          lastGlobalPosition: checkpoint,
          lastCheckpointedGlobalPosition: checkpoint,
          eventsSinceCheckpoint: 0,
          processed: 0,
          cascadeInProgress: false,
        });
        const advanceProgress = async (
          progress: SubscriptionBatchProgress,
          event: SubscriptionTransportEvent,
        ): Promise<void> => {
          progress.lastGlobalPosition = event.globalPosition;
          progress.processed += 1;
          progress.eventsSinceCheckpoint += 1;
          if (progress.eventsSinceCheckpoint >= checkpointBatchSize) {
            await saveLeasedSubscriptionCheckpoint(progress.lastGlobalPosition);
            progress.lastCheckpointedGlobalPosition = progress.lastGlobalPosition;
            progress.eventsSinceCheckpoint = 0;
          }
        };
        const applyStoredEventsIndividually = async (
          events: readonly SubscriptionTransportEvent[],
          knownFailure?: Readonly<{ eventId: string; error: unknown }>,
        ): Promise<SubscriptionBatchProgress> => {
          const progress = initialProgress();
          const recordPoisonEvent = (event: SubscriptionTransportEvent, error: unknown) =>
            recordProjectionPoisonEvent(targetPool, {
              projectionKey: checkpointKey,
              projectionName: subscription.projectionName,
              targetContextName,
              sourceContextName: subscription.sourceContextName,
              subscriptionVersion: subscription.subscriptionVersion,
              streamId: event.streamId,
              streamVersion: event.streamVersion,
              eventId: String(event.id),
              eventType: event.type,
              globalPosition: event.globalPosition,
              error,
            });
          const applicationStatuses = await loadSubscriptionApplicationStatuses(
            targetPool,
            checkpointKey,
            events.map((event) => String(event.id)),
          );

          for (const event of events) {
            context?.throwIfLeaseLost?.();
            const handler = (subscription.handlers as Readonly<Record<string, ProjectorHandler | undefined>>)[
              event.type
            ];

            if (matchesSubscriptionEvent(event, { ...subscription, eventTypes: subscriptionEventTypes }) && handler) {
              if (errorPolicy === "strict-per-stream") {
                const blockedStream = await loadProjectionBlockedStream(targetPool, checkpointKey, event.streamId);

                if (blockedStream) {
                  await recordProjectionDeferredBlockedStreamEvent(targetPool, {
                    projectionKey: checkpointKey,
                    streamId: event.streamId,
                    streamVersion: event.streamVersion,
                    globalPosition: event.globalPosition,
                  });

                  await advanceProgress(progress, event);
                  continue;
                }
              }

              if (applicationStatuses.get(String(event.id)) === "applied") {
                await advanceProgress(progress, event);
                continue;
              }

              let cascadeRefreshedThisEvent = 0;
              try {
                if (knownFailure?.eventId === String(event.id)) {
                  throw knownFailure.error;
                }

                const applicationResult = await withProjectionTransaction(
                  targetPool,
                  projectionRunContext,
                  async (client) => {
                    const claimResult = await claimSubscriptionApplication(client, checkpointKey, event, context);
                    if (claimResult === "already-applied") {
                      return "already-applied" as const;
                    }

                    // Bound the event's cascade fan-out: the handler refreshes at most
                    // `cascadeChunkSize` dependent rows per pass, recording a durable
                    // per-site cursor. A fan-out that fits leaves the controller
                    // unexhausted and the event is marked applied; a larger fan-out
                    // commits this chunk, leaves the event `started`, and resumes next
                    // pass so the checkpoint never advances over a partial cascade.
                    const cascadeController = createDbProjectionCascadeController(client, {
                      projectionKey: checkpointKey,
                      eventId: String(event.id),
                      budget: cascadeChunkSize,
                    });
                    await runInProjectionCascadeContext(cascadeController, () =>
                      runInProjectionDbContext(client, () =>
                        handler(event, {
                          db: client,
                          throwIfLeaseLost: context?.throwIfLeaseLost,
                          readSourceStreamHistory: sourceHistoryReader(event, client, context),
                          hasSourceProjectionApplied: sourceProjectionAppliedReader(event, client, context),
                        }),
                      ),
                    );
                    context?.throwIfLeaseLost?.();
                    if (cascadeController.isExhausted()) {
                      cascadeRefreshedThisEvent = cascadeController.refreshedCount();
                      return "cascade-incomplete" as const;
                    }

                    await clearCascadeProgress(client, checkpointKey, String(event.id));
                    await recordSubscriptionApplicationCompleted(
                      client,
                      checkpointKey,
                      String(event.id),
                      "applied",
                      null,
                      context,
                    );
                    return "applied" as const;
                  },
                  transactionTelemetry,
                );
                if (applicationResult === "cascade-incomplete") {
                  // The chunk committed but the event is not fully applied. Report the
                  // chunk as progress so the runner reschedules, keep the source
                  // checkpoint pinned before this event, and resume it next pass.
                  progress.processed += Math.max(1, cascadeRefreshedThisEvent);
                  progress.cascadeInProgress = true;
                  break;
                }
                if (applicationResult === "already-applied") {
                  await advanceProgress(progress, event);
                  continue;
                }
              } catch (error) {
                if (isTransientSubscriptionApplyError(error, errorPolicy)) {
                  const failureResult = await recordSubscriptionApplicationFailure(
                    targetPool,
                    checkpointKey,
                    event,
                    "transient",
                    error,
                    context,
                  );
                  if (failureResult === "already-applied") {
                    await advanceProgress(progress, event);
                    continue;
                  }

                  // Single-event transaction-budget watchdog. There is no smaller
                  // replay unit to fall back to, so an event that can never fit its
                  // transaction budget would roll back and be re-read forever,
                  // stalling the whole projection (and monopolising the shared runner
                  // slot). Once such an event has been stuck longer than the escalation
                  // budget, quarantine it as poison so the checkpoint advances and the
                  // rest of the backlog drains; operators retry it via the blocked-stream
                  // path once the underlying handler is bounded. Only deterministic
                  // budget overruns escalate — ordinary transient blips still retry.
                  if (
                    (checkpointBatchSize === 1 || batchBoundedCascades) &&
                    isProjectionTransactionBudgetExceededError(error) &&
                    ((await loadSubscriptionApplicationAgeMs(targetPool, checkpointKey, String(event.id))) ?? 0) >=
                      transactionBudgetEscalationMs
                  ) {
                    const poisonClaim = await recordSubscriptionApplicationFailure(
                      targetPool,
                      checkpointKey,
                      event,
                      "poison",
                      error,
                      context,
                    );
                    if (poisonClaim !== "already-applied") {
                      await recordPoisonEvent(event, error);
                    }
                    await advanceProgress(progress, event);
                    continue;
                  }

                  if (progress.lastGlobalPosition !== progress.lastCheckpointedGlobalPosition) {
                    await saveLeasedSubscriptionCheckpoint(progress.lastGlobalPosition);
                    progress.lastCheckpointedGlobalPosition = progress.lastGlobalPosition;
                  }
                  throw error;
                }

                const failureResult = await recordSubscriptionApplicationFailure(
                  targetPool,
                  checkpointKey,
                  event,
                  "poison",
                  error,
                  context,
                );
                if (failureResult === "already-applied") {
                  await advanceProgress(progress, event);
                  continue;
                }

                await recordPoisonEvent(event, error);
              }
            }

            await advanceProgress(progress, event);
          }

          return progress;
        };
        const applyStoredEventsAsBatch = async (
          events: readonly SubscriptionTransportEvent[],
        ): Promise<SubscriptionBatchProgress> => {
          const progress = initialProgress();
          const singleEventCascade = handlerKind === "projection" && events.length === 1;
          let cascadeIncomplete = false;
          let cascadeRefreshed = 0;
          await withProjectionTransaction(
            targetPool,
            projectionRunContext,
            async (client) => {
              context?.throwIfLeaseLost?.();
              const applicableEvents = events.flatMap((event) => {
                const handler = (subscription.handlers as Readonly<Record<string, ProjectorHandler | undefined>>)[
                  event.type
                ];
                return matchesSubscriptionEvent(event, { ...subscription, eventTypes: subscriptionEventTypes }) &&
                  handler
                  ? [{ event, handler }]
                  : [];
              });
              const blockedStreams =
                errorPolicy === "strict-per-stream"
                  ? await loadProjectionBlockedStreamsForBatch(
                      client,
                      checkpointKey,
                      applicableEvents.map(({ event }) => event.streamId),
                    )
                  : new Set<string>();
              const claimCandidates: Array<Readonly<{ event: SubscriptionTransportEvent; handler: ProjectorHandler }>> =
                [];

              for (const { event, handler } of applicableEvents) {
                if (blockedStreams.has(event.streamId)) {
                  await recordProjectionDeferredBlockedStreamEvent(client, {
                    projectionKey: checkpointKey,
                    streamId: event.streamId,
                    streamVersion: event.streamVersion,
                    globalPosition: event.globalPosition,
                  });
                  continue;
                }

                claimCandidates.push({ event, handler });
              }

              const alreadyAppliedEventIds = await claimSubscriptionApplicationsForBatch(
                client,
                checkpointKey,
                claimCandidates.map(({ event }) => event),
                context,
              );
              const completedEventIds: string[] = [];
              for (const { event, handler } of claimCandidates) {
                context?.throwIfLeaseLost?.();
                const eventId = String(event.id);
                if (alreadyAppliedEventIds.has(eventId)) {
                  continue;
                }

                const cascadeController =
                  singleEventCascade || batchBoundedCascades
                    ? createDbProjectionCascadeController(client, {
                        projectionKey: checkpointKey,
                        eventId,
                        budget: cascadeChunkSize,
                      })
                    : undefined;
                try {
                  const runHandler = () =>
                    runInProjectionDbContext(client, () =>
                      handler(event, {
                        db: client,
                        throwIfLeaseLost: context?.throwIfLeaseLost,
                        readSourceStreamHistory: sourceHistoryReader(event, client, context),
                        hasSourceProjectionApplied: sourceProjectionAppliedReader(event, client, context),
                      }),
                    );
                  await (cascadeController
                    ? runInProjectionCascadeContext(cascadeController, runHandler)
                    : runHandler());
                } catch (error) {
                  throw new BatchEventApplyError(String(event.id), error);
                }
                context?.throwIfLeaseLost?.();
                if (cascadeController?.isExhausted()) {
                  // Roll back the batch before retrying in order, with the existing
                  // per-event transactions that can commit a partial cascade safely.
                  if (!singleEventCascade) throw new BatchCascadeNeedsOwnTransaction();
                  // The cascade committed a chunk but is not done; leave the event
                  // `started` and signal the pass so the checkpoint stays pinned.
                  cascadeIncomplete = true;
                  cascadeRefreshed = cascadeController.refreshedCount();
                  continue;
                }
                if (cascadeController && (!batchBoundedCascades || cascadeController.hasVisitedSite())) {
                  await clearCascadeProgress(client, checkpointKey, eventId);
                }
                completedEventIds.push(eventId);
              }

              await recordSubscriptionApplicationsCompletedForBatch(client, checkpointKey, completedEventIds, context);
            },
            transactionTelemetry,
          );

          if (cascadeIncomplete) {
            // Keep the checkpoint before this (still unapplied) event; report the
            // chunk as progress so the runner reschedules to resume it.
            progress.cascadeInProgress = true;
            progress.processed = Math.max(1, cascadeRefreshed);
            return progress;
          }

          if (events.length > 0) {
            progress.lastGlobalPosition = events[events.length - 1]!.globalPosition;
            progress.eventsSinceCheckpoint = events.length;
            progress.processed = events.length;
          }

          return progress;
        };
        const events = storedEvents.map((storedEvent) => toTransportEvent(storedEvent));
        const progress =
          handlerKind === "reaction" || storedEvents.length > checkpointBatchSize
            ? await applyStoredEventsIndividually(events)
            : await applyStoredEventsAsBatch(events).catch((error: unknown) => {
                if (
                  error instanceof BatchCascadeNeedsOwnTransaction ||
                  (batchBoundedCascades && isProjectionTransactionBudgetExceededError(error))
                ) {
                  return applyStoredEventsIndividually(events);
                }
                if (!(error instanceof BatchEventApplyError)) {
                  throw error;
                }

                // A transient batch failure (projection transaction cap, lease
                // loss, retryable Postgres error) says nothing about the event
                // it happened to trip on — the batch's CUMULATIVE work blew the
                // budget. Replaying the recorded error against that event would
                // mark it failed without ever re-executing it and fail the
                // whole pass (issue #4751: a fan-out heavy event repeatedly
                // burned the full transaction budget, rolled back, and the
                // replayed timeout guaranteed a runner failure every pass).
                // Re-run individually WITHOUT the known failure so each event
                // gets its own fresh transaction and full budget; only
                // deterministic (poison-shaped) failures skip re-execution.
                if (isTransientSubscriptionApplyError(error.originalError, errorPolicy)) {
                  return applyStoredEventsIndividually(events);
                }

                return applyStoredEventsIndividually(events, {
                  eventId: error.eventId,
                  error: error.originalError,
                });
              });
        let lastGlobalPosition = progress.lastGlobalPosition;
        let lastCheckpointedGlobalPosition = progress.lastCheckpointedGlobalPosition;
        const processed = progress.processed;

        if (lastGlobalPosition !== lastCheckpointedGlobalPosition) {
          await saveLeasedSubscriptionCheckpoint(lastGlobalPosition);
          lastCheckpointedGlobalPosition = lastGlobalPosition;
        }
        // A cascade still in progress leaves an unapplied event at
        // `lastGlobalPosition + 1`; the idle tail fast-forward must not skip it.
        if (storedEvents.length < batchSize && !progress.cascadeInProgress) {
          // Only the head captured before readAll certifies an irrelevant tail.
          // A concurrent refresh can observe applicable events outside this pass.
          const consumedSourceHeadGlobalPosition = isGlobalPositionGreater(lastGlobalPosition, sourceHeadGlobalPosition)
            ? lastGlobalPosition
            : sourceHeadGlobalPosition;

          if (lastGlobalPosition !== consumedSourceHeadGlobalPosition) {
            const checkpointBeforeTailFastForward = lastGlobalPosition;
            lastGlobalPosition = consumedSourceHeadGlobalPosition;
            const persistedTailFastForward = await persistIdleCheckpointFastForward(
              checkpointBeforeTailFastForward,
              lastGlobalPosition,
              saveLeasedSubscriptionCheckpoint,
              context?.settleIdleCheckpoints === true,
            );
            if (persistedTailFastForward) {
              lastCheckpointedGlobalPosition = lastGlobalPosition;
            }
          }
        }
        const errorSummary = await loadProjectionErrorSummary(targetPool, checkpointKey);
        status.initialized = hasPersistedCheckpoint;
        status.lastGlobalPosition = lastGlobalPosition;
        if (isGlobalPositionGreater(lastGlobalPosition, status.sourceHeadGlobalPosition)) {
          status.sourceHeadGlobalPosition = lastGlobalPosition;
        }
        status.outstandingEventCount = calculateOutstandingEventCount(
          lastGlobalPosition,
          status.sourceHeadGlobalPosition,
        );
        applyLagMetrics(status, processed > 0 ? null : "0");
        status.processedEvents += processed;
        status.blockedStreamCount = errorSummary.blockedStreamCount;
        status.poisonEventCount = errorSummary.poisonEventCount;
        status.state = deriveSubscriptionReplayState(lastGlobalPosition, status.sourceHeadGlobalPosition, errorSummary);
        status.updatedAt = new Date().toISOString();

        return {
          processed,
          lastGlobalPosition,
          state: status.state === "degraded" ? "degraded" : "running",
          blockedStreams: status.blockedStreamCount,
          poisonEvents: status.poisonEventCount,
        };
      } catch (error) {
        status.state = "error";
        status.lastError = error instanceof Error ? error.message : "Unknown subscription replay failure.";
        status.updatedAt = new Date().toISOString();
        throw error;
      }
    },
  };
}

export function resolveModuleSubscriptions(
  mountedContexts: readonly MountedContextRuntimeEntry[],
): readonly ContextSubscriptionRunner[] {
  const contextsByName = new Map(mountedContexts.map((entry) => [entry.contextName, entry]));
  const mountedContextNames = new Set(contextsByName.keys());
  const runners: ContextSubscriptionRunner[] = [];

  for (const entry of mountedContexts) {
    if (entry.mountRole === "source-only") {
      continue;
    }

    const declaredGroups = resolveDeclaredProjectionGroups(entry);
    const projectionSourcesByName = new Map(
      declaredGroups.map((group) => [group.projectionName, group.sourceContextNames]),
    );
    const deferredProjectionNames = resolveDeferredProjectionNames(entry, declaredGroups);
    const declaredSubscriptions = entry.module.buildSubscriptions?.(entry.services) ?? [];
    validateModuleSubscriptionDeclarations(entry, declaredSubscriptions, deferredProjectionNames);
    for (const declaration of entry.module.eventSubscriptions ?? []) {
      if (
        deferredProjectionNames.has(declaration.projectionName) &&
        !mountedContextNames.has(declaration.sourceContextName) &&
        declaration.sourceContextMount !== "when-mounted" &&
        declaration.sourceContextMount !== "when-all-sources-mounted"
      ) {
        throw new Error(
          `Context '${entry.contextName}' deferred subscription source '${declaration.sourceContextName}' is not mounted in the runtime.`,
        );
      }
    }
    const inlineProjectionNames = new Set(
      entry.projectionHandlerSets.filter((set) => set.inlineApply === true).map((set) => set.projectionName),
    );
    const declaredProjectionNames = new Set(declaredSubscriptions.map((subscription) => subscription.projectionName));
    const subscriptions = [
      ...declaredSubscriptions.map((subscription) =>
        subscription.sourceContextName === entry.contextName && inlineProjectionNames.has(subscription.projectionName)
          ? { ...subscription, inlineApply: true }
          : subscription,
      ),
      ...(entry.projectionHandlerSets ?? [])
        .map((set, index) => ({ set, index }))
        .filter(({ set }) => !declaredProjectionNames.has(set.projectionName))
        .map(({ set, index }) => createLocalProjectionSubscription(entry.contextName, set, index)),
    ];

    for (const subscription of subscriptions) {
      validateSubscriptionEventFilters(entry.contextName, subscription);
      if (
        subscription.sourceContextMount === "when-all-sources-mounted" &&
        !allProjectionSourcesMounted(subscription, projectionSourcesByName, mountedContextNames)
      ) {
        continue;
      }

      const sourceEntry = contextsByName.get(subscription.sourceContextName);
      if (!sourceEntry) {
        if (subscription.sourceContextMount === "when-mounted") {
          continue;
        }

        throw new Error(
          `Context '${entry.contextName}' declared subscription '${subscription.subscriptionName}' for '${subscription.sourceContextName}', but that source context is not mounted in the runtime.`,
        );
      }

      runners.push(createSubscriptionRunner(entry.contextName, entry.pool, sourceEntry.pool, subscription));
    }
  }

  return sortSubscriptionRunners(runners);
}

export class LocalProjectorSubscriptionDeclarationError extends Error {
  constructor(contextName: string, sourceContextName: string, projectionName: string) {
    super(
      `Context '${contextName}' declares an event subscription from source context '${sourceContextName}' for projection '${projectionName}', but only a local ProjectionHandlerSet resolves it. Register a subscription handler for the declaration or remove the declaration.`,
    );
    this.name = "LocalProjectorSubscriptionDeclarationError";
  }
}

function validateModuleSubscriptionDeclarations(
  entry: MountedContextRuntimeEntry,
  builtSubscriptions: readonly BcEventSubscription[],
  deferredProjectionNames: ReadonlySet<string>,
): void {
  const eventSubscriptions = entry.module.eventSubscriptions ?? [];
  const eventReactions = entry.module.eventReactions ?? [];

  for (const projectionName of deferredProjectionNames) {
    if (
      builtSubscriptions.some((subscription) => subscription.projectionName === projectionName) ||
      entry.projectionHandlerSets.some((set) => set.projectionName === projectionName)
    ) {
      throw new Error(
        `Context '${entry.contextName}' deferred projection '${projectionName}' must not build handlers.`,
      );
    }
  }

  for (const subscription of builtSubscriptions.filter(
    (candidate) => (candidate.handlerKind ?? "projection") === "projection",
  )) {
    const declaration = eventSubscriptions.find(
      (candidate) =>
        candidate.sourceContextName === subscription.sourceContextName &&
        candidate.projectionName === subscription.projectionName,
    );
    if (!declaration) {
      throw new Error(
        `Context '${entry.contextName}' built an event subscription from source context '${subscription.sourceContextName}' for projection '${subscription.projectionName}', but its exposed eventSubscriptions declarations do not contain it.`,
      );
    }
  }

  for (const subscription of builtSubscriptions.filter((candidate) => candidate.handlerKind === "reaction")) {
    const reactionName = subscription.reactionName ?? subscription.projectionName;
    const declaration = eventReactions.find(
      (candidate) =>
        candidate.sourceContextName === subscription.sourceContextName && candidate.reactionName === reactionName,
    );
    if (!declaration) {
      throw new Error(
        `Context '${entry.contextName}' built an event reaction from source context '${subscription.sourceContextName}' for reaction '${reactionName}', but its exposed eventReactions declarations do not contain it.`,
      );
    }
  }

  for (const declaration of eventSubscriptions) {
    if (deferredProjectionNames.has(declaration.projectionName)) continue;
    const hasRegisteredHandler = builtSubscriptions.some(
      (subscription) =>
        (subscription.handlerKind ?? "projection") === "projection" &&
        subscription.sourceContextName === declaration.sourceContextName &&
        subscription.projectionName === declaration.projectionName,
    );
    const hasSelfSourcedLocalProjector =
      declaration.sourceContextName === entry.contextName &&
      entry.projectionHandlerSets.some((set) => set.projectionName === declaration.projectionName);

    if (!hasRegisteredHandler && hasSelfSourcedLocalProjector) {
      throw new LocalProjectorSubscriptionDeclarationError(
        entry.contextName,
        declaration.sourceContextName,
        declaration.projectionName,
      );
    }

    if (!hasRegisteredHandler) {
      throw new Error(
        `Context '${entry.contextName}' declares an event subscription from source context '${declaration.sourceContextName}' for projection '${declaration.projectionName}', but no registered handler can resolve it.`,
      );
    }
  }

  for (const declaration of eventReactions) {
    const hasRegisteredHandler = builtSubscriptions.some(
      (subscription) =>
        subscription.handlerKind === "reaction" &&
        subscription.sourceContextName === declaration.sourceContextName &&
        (subscription.reactionName ?? subscription.projectionName) === declaration.reactionName,
    );

    if (!hasRegisteredHandler) {
      throw new Error(
        `Context '${entry.contextName}' declares an event reaction from source context '${declaration.sourceContextName}' for reaction '${declaration.reactionName}', but no registered handler can resolve it.`,
      );
    }
  }
}

function resolveDeclaredProjectionGroups(entry: MountedContextRuntimeEntry): readonly BcProjectionGroup[] {
  return entry.module.buildProjectionGroups?.(entry.services) ?? entry.module.projectionGroups ?? [];
}

export function resolveDeferredProjectionNames(
  entry: MountedContextRuntimeEntry,
  groups: readonly Pick<
    BcProjectionGroup,
    "projectionName" | "requiredDuringBootstrap" | "handlerKind" | "sourceContextNames"
  >[],
): ReadonlySet<string> {
  const declarations = entry.module.eventSubscriptions ?? [];
  const deferred = new Set<string>();
  const checked = new Set<string>();
  for (const { projectionName, deferUntilHostPort: portName } of declarations) {
    if (portName === undefined || checked.has(projectionName)) continue;
    if (
      typeof portName !== "string" ||
      !portName ||
      portName !== portName.trim() ||
      !entry.module.hostPorts?.some((port) => port.portName === portName)
    ) {
      throw new Error(`Context '${entry.contextName}' declares invalid or unknown deferUntilHostPort '${portName}'.`);
    }
    if (typeof entry.module.hasHostPort !== "function") {
      throw new Error(`Context '${entry.contextName}' declares deferUntilHostPort but has no hasHostPort resolver.`);
    }
    const matchingGroups = groups.filter((group) => group.projectionName === projectionName);
    const group = matchingGroups[0];
    if (
      matchingGroups.length !== 1 ||
      !group ||
      group.requiredDuringBootstrap !== false ||
      (group.handlerKind ?? "projection") !== "projection"
    ) {
      throw new Error(
        `Context '${entry.contextName}' host-port deferral requires exactly one non-required projection group '${projectionName}'.`,
      );
    }
    const members = declarations.filter((candidate) => candidate.projectionName === projectionName);
    if (
      members.some((member) => member.deferUntilHostPort !== portName) ||
      entry.module.eventReactions?.some((reaction) => reaction.reactionName === projectionName) ||
      group.sourceContextNames.some((source) => !members.some((member) => member.sourceContextName === source)) ||
      members.some((member) => !group.sourceContextNames.includes(member.sourceContextName))
    ) {
      throw new Error(
        `Context '${entry.contextName}' host-port deferral cannot suppress a mixed or partial group '${projectionName}'; sources must match subscriptions.`,
      );
    }
    const available = entry.module.hasHostPort(entry.services, portName);
    if (typeof available !== "boolean") {
      throw new Error(`Context '${entry.contextName}' hasHostPort '${portName}' must return a boolean.`);
    }
    if (!available) deferred.add(projectionName);
    checked.add(projectionName);
  }
  return deferred;
}

function allProjectionSourcesMounted(
  subscription: BcEventSubscription,
  projectionSourcesByName: ReadonlyMap<string, readonly string[]>,
  mountedContextNames: ReadonlySet<string>,
): boolean {
  const sourceContextNames = projectionSourcesByName.get(subscription.projectionName);
  if (!sourceContextNames) {
    return mountedContextNames.has(subscription.sourceContextName);
  }

  return sourceContextNames.every((sourceContextName) => mountedContextNames.has(sourceContextName));
}

const LOCAL_PROJECTION_SUBSCRIPTION_VERSION = 1;

/** The checkpoint key of a context's own projection handler set (its local subscription). */
export function localProjectionCheckpointKey(contextName: string, projectionName: string): string {
  return createCheckpointKey({
    projectionName,
    sourceContextName: contextName,
    subscriptionVersion: LOCAL_PROJECTION_SUBSCRIPTION_VERSION,
  });
}

function createLocalProjectionSubscription(
  contextName: string,
  projection: BcProjectionHandlerSet,
  order: number,
): BcEventSubscription {
  return {
    subscriptionName: `${contextName}.${projection.projectionName}`,
    handlerKind: "projection",
    sourceContextName: contextName,
    projectionName: projection.projectionName,
    subscriptionVersion: LOCAL_PROJECTION_SUBSCRIPTION_VERSION,
    handlers: projection.handlers,
    inlineApply: projection.inlineApply === true,
    eventTypes: projection.eventTypes,
    streamPrefixes: projection.streamPrefixes ?? [`${contextName}.`],
    errorPolicy: projection.errorPolicy,
    batchSize: projection.batchSize,
    checkpointBatchSize: projection.checkpointBatchSize,
    order,
  };
}

function validateSubscriptionEventFilters(contextName: string, subscription: BcEventSubscription): void {
  if (!subscription.eventTypes) {
    return;
  }

  const declaredEventTypes = new Set(subscription.eventTypes);
  const missingEventTypes = Object.keys(subscription.handlers)
    .filter((eventType) => !declaredEventTypes.has(eventType))
    .sort();

  if (missingEventTypes.length > 0) {
    throw new Error(
      `Context '${contextName}' subscription '${subscription.subscriptionName}' for projection '${subscription.projectionName}' declares eventTypes that do not cover handler event types. Missing: [${missingEventTypes.join(", ")}]. Add the missing event type(s) to the bounded context manifest or remove the handler.`,
    );
  }
}

const PROJECTION_DEPENDENCY_WAIT_EVENT_ID = "projectionDependencyWaitEventId";

/**
 * A transient failure raised by a handler that waits for another projection to
 * apply the event first. A background runner retries it like any transient
 * failure; a synchronous drain takes it as a reason for another pass, so the
 * projection it waits on can catch up within the same drain.
 */
export function createProjectionDependencyWaitError(message: string, eventId: string): Error {
  const error = createTransientProjectionError(message) as Error & {
    [PROJECTION_DEPENDENCY_WAIT_EVENT_ID]: string;
  };
  error[PROJECTION_DEPENDENCY_WAIT_EVENT_ID] = eventId;
  return error;
}

/** The event a dependency wait is held on, or null for any other failure. */
export function projectionDependencyWaitEventId(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !(PROJECTION_DEPENDENCY_WAIT_EVENT_ID in error)) {
    return null;
  }
  const eventId = (error as Record<string, unknown>)[PROJECTION_DEPENDENCY_WAIT_EVENT_ID];
  return typeof eventId === "string" ? eventId : null;
}

/**
 * Runs every runner until a pass applies nothing, and answers how many events
 * the passes applied. A runner held by a dependency wait keeps the drain going
 * while other runners still apply events or the held runner moves on to a
 * later event; a pass that changes neither rethrows the wait, so a dependency
 * that never catches up fails the drain instead of spinning.
 */
async function drainRunnerPasses(
  runners: readonly ContextSubscriptionRunner[],
  context?: ProjectionRunContext,
): Promise<number> {
  return drainRunnerPassesWith(runners, () => context);
}

async function drainRunnerPassesWith(
  runners: readonly ContextSubscriptionRunner[],
  contextFor: (runner: ContextSubscriptionRunner) => ProjectionRunContext | undefined,
): Promise<number> {
  let totalProcessed = 0;
  let previousHolds: string | null = null;

  for (;;) {
    let processed = 0;
    const holds: { readonly key: string; readonly error: unknown }[] = [];

    for (const runner of sortSubscriptionRunners(runners)) {
      const context = contextFor(runner);
      context?.throwIfLeaseLost?.();
      try {
        const result = await runner.runOnce(context);
        processed += result.processed;
      } catch (error) {
        const heldEventId = projectionDependencyWaitEventId(error);
        if (heldEventId === null) throw error;
        holds.push({ key: `${runner.checkpointKey} ${heldEventId}`, error });
      }
    }
    totalProcessed += processed;

    if (holds.length === 0) {
      if (processed === 0) return totalProcessed;
      continue;
    }

    const holdKey = holds.map((hold) => hold.key).join("\n");
    if (processed === 0 && holdKey === previousHolds) {
      throw holds[0]!.error;
    }
    previousHolds = holdKey;
  }
}

export async function drainSubscriptionRunners(
  runners: readonly ContextSubscriptionRunner[],
  context?: ProjectionRunContext,
): Promise<void> {
  await drainRunnerPasses(runners, context);
}

/** Runs work while the named projection group's lease is held, as `ProjectionGroupLeaseRunner` does. */
export type LocalProjectionLeaseRunner = <T>(
  group: Readonly<{ targetContextName: string; projectionName: string }>,
  signal: AbortSignal | undefined,
  work: (context: ProjectionRunContext) => Promise<T>,
) => Promise<T>;

type LocalProjectionLeaseScope = Readonly<{
  runWithLease: LocalProjectionLeaseRunner;
  signal?: AbortSignal;
  held: ReadonlyMap<string, ProjectionRunContext>;
}>;

const localProjectionLeaseScope = new AsyncLocalStorage<LocalProjectionLeaseScope>();

/**
 * Seed code drains and rebuilds its own context's projections directly, outside the worker. Inside this
 * scope every such drain or rebuild that is not given a run context first takes the lease of each group
 * it applies, the same `projection-group:<name>` lease the worker and the native host take, and runs each
 * runner under its own group's context. Without it, a seed and a runner could apply one group at once.
 */
export function runWithLocalProjectionLeases<T>(
  runWithLease: LocalProjectionLeaseRunner,
  signal: AbortSignal | undefined,
  work: () => Promise<T>,
): Promise<T> {
  return localProjectionLeaseScope.run({ runWithLease, signal, held: new Map() }, work);
}

function localProjectionGroupKey(runner: Pick<ContextSubscriptionRunner, "targetContextName" | "projectionName">) {
  return `${runner.targetContextName}.${runner.projectionName}`;
}

async function withLocalProjectionLeases<T>(
  runners: readonly ContextSubscriptionRunner[],
  context: ProjectionRunContext | undefined,
  work: (contextFor: (runner: ContextSubscriptionRunner) => ProjectionRunContext | undefined) => Promise<T>,
): Promise<T> {
  const scope = context === undefined ? localProjectionLeaseScope.getStore() : undefined;
  if (!scope) return work(() => context);
  // Take leases in sorted key order so two scoped seeds cannot wait on each other. A nested drain
  // reuses the leases its enclosing one already holds instead of waiting on itself; it may take a
  // further group that sorts before a held one, the one exception to that order.
  const groups = [...new Map(runners.map((runner) => [localProjectionGroupKey(runner), runner])).entries()]
    .filter(([key]) => !scope.held.has(key))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const held = new Map(scope.held);
  const contextFor = (runner: ContextSubscriptionRunner) => held.get(localProjectionGroupKey(runner));
  const acquire = (index: number): Promise<T> => {
    if (index === groups.length) {
      return localProjectionLeaseScope.run({ ...scope, held }, () => work(contextFor));
    }
    const [key, runner] = groups[index]!;
    return scope.runWithLease(
      { targetContextName: runner.targetContextName, projectionName: runner.projectionName },
      scope.signal,
      async (leaseContext) => {
        held.set(key, leaseContext);
        try {
          return await acquire(index + 1);
        } finally {
          held.delete(key);
        }
      },
    );
  };
  return acquire(0);
}

function createLocalProjectionRunners(
  contextName: string,
  pool: PgTransactionalPool,
  projectionHandlerSets: readonly BcProjectionHandlerSet[],
): ContextSubscriptionRunner[] {
  return projectionHandlerSets.map((projectionHandlerSet, index) =>
    createSubscriptionRunner(
      contextName,
      pool,
      pool,
      createLocalProjectionSubscription(contextName, projectionHandlerSet, index),
    ),
  );
}

export async function drainLocalProjectionHandlerSets(
  contextName: string,
  pool: PgTransactionalPool,
  projectionHandlerSets: readonly BcProjectionHandlerSet[],
  context?: ProjectionRunContext,
): Promise<void> {
  const runners = createLocalProjectionRunners(contextName, pool, projectionHandlerSets);
  await withLocalProjectionLeases(runners, context, (contextFor) => drainRunnerPassesWith(runners, contextFor));
}

export async function rebuildLocalProjectionHandlerSets(
  contextName: string,
  pool: PgTransactionalPool,
  projectionHandlerSets: readonly BcProjectionHandlerSet[],
  context?: ProjectionRunContext,
): Promise<void> {
  const runners = createLocalProjectionRunners(contextName, pool, projectionHandlerSets);
  await withLocalProjectionLeases(runners, context, async (contextFor) => {
    for (const runner of sortSubscriptionRunners(runners)) {
      const runnerContext = contextFor(runner);
      runnerContext?.throwIfLeaseLost?.();
      // Before the reset for a rebuild that dies halfway, and below for rows read before the replay ended.
      await advanceActiveProjectionGeneration(pool, runner);
      await runner.reset(runnerContext);
    }
    await drainRunnerPassesWith(runners, contextFor);
    for (const runner of runners) {
      contextFor(runner)?.throwIfLeaseLost?.();
      await advanceActiveProjectionGeneration(pool, runner);
    }
  });
}

export async function retryLocalProjectionBlockedStream(
  contextName: string,
  pool: PgTransactionalPool,
  projectionHandlerSet: BcProjectionHandlerSet,
  streamId: string,
  context?: ProjectionRunContext,
): Promise<ProjectionStreamRetryResult> {
  const runner = createSubscriptionRunner(
    contextName,
    pool,
    pool,
    createLocalProjectionSubscription(contextName, projectionHandlerSet, 0),
  );

  return withLocalProjectionLeases([runner], context, (contextFor) =>
    runner.retryBlockedStream(streamId, contextFor(runner)),
  );
}

export async function drainContextProcesses(
  processSet: ContextProcessSet,
  context?: ProjectionRunContext,
): Promise<number> {
  return drainRunnerPasses(processSet.subscriptionRunners ?? [], context);
}

export async function syncContextSubscriptions(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    subscriptionRunners: readonly ContextSubscriptionRunner[];
  }>,
  contextName: string,
): Promise<void> {
  const targetContext = runtime.mountedContexts.find((entry) => entry.contextName === contextName);
  if (!targetContext) {
    throw new Error(`Runtime is missing mounted context '${contextName}'.`);
  }

  await drainContextProcesses({
    subscriptionRunners: runtime.subscriptionRunners.filter((runner) => runner.targetContextName === contextName),
  });
}

function getProjectionOperationTargets(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    subscriptionRunners: readonly ContextSubscriptionRunner[];
  }>,
  projectionKey: string,
): readonly Readonly<{ projectionKey: string; pool: PgTransactionalPool }>[] {
  const poolsByContextName = new Map(runtime.mountedContexts.map((entry) => [entry.contextName, entry.pool]));
  const exactRunner = runtime.subscriptionRunners.find((runner) => runner.checkpointKey === projectionKey);
  const runners = exactRunner
    ? [exactRunner]
    : runtime.subscriptionRunners.filter(
        (runner) => `${runner.targetContextName}.${runner.projectionName}` === projectionKey,
      );

  if (runners.length === 0) {
    throw new Error(`Runtime is missing projection operations storage for '${projectionKey}'.`);
  }

  return runners.map((runner) => {
    const pool = poolsByContextName.get(runner.targetContextName);
    if (!pool) {
      throw new Error(`Runtime is missing projection operations storage for '${runner.checkpointKey}'.`);
    }

    return { projectionKey: runner.checkpointKey, pool };
  });
}

export async function listProjectionBlockedStreamDetails(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    subscriptionRunners: readonly ContextSubscriptionRunner[];
  }>,
  projectionKey: string,
  options: Readonly<{
    poisonEventLimit?: number;
  }> = {},
): Promise<ProjectionBlockedStreamDetails> {
  const targets = getProjectionOperationTargets(runtime, projectionKey);
  const storesByPool = new Map<PgTransactionalPool, ReturnType<typeof createPostgresProjectionStore>>();
  const blockedStreams: ProjectionBlockedStream[] = [];
  const poisonEvents: ProjectionPoisonEvent[] = [];

  for (const target of targets) {
    let store = storesByPool.get(target.pool);
    if (!store) {
      store = createPostgresProjectionStore({ db: target.pool });
      storesByPool.set(target.pool, store);
    }

    blockedStreams.push(...((await store.listBlockedStreams?.(target.projectionKey)) ?? []));
    poisonEvents.push(
      ...((await store.listPoisonEvents?.(target.projectionKey, options.poisonEventLimit ?? 50)) ?? []),
    );
  }

  return {
    projectionKey,
    blockedStreams,
    poisonEvents,
  };
}

export async function retryProjectionBlockedStream(
  runtime: Readonly<{
    subscriptionRunners: readonly ContextSubscriptionRunner[];
  }>,
  projectionKey: string,
  streamId: string,
  context?: ProjectionRunContext,
): Promise<ProjectionStreamRetryResult> {
  const runner = runtime.subscriptionRunners.find((candidate) => candidate.checkpointKey === projectionKey);
  if (!runner) {
    throw new Error(
      `Runtime is missing subscription runner '${projectionKey}'. Local projector stream retry is not available through this operation yet.`,
    );
  }

  return runner.retryBlockedStream(streamId, context);
}

export async function drainContextRuntime(
  runtime: Readonly<{
    subscriptionRunners?: readonly ContextSubscriptionRunner[];
  }>,
  context?: ProjectionRunContext,
): Promise<void> {
  await drainContextProcesses({ subscriptionRunners: runtime.subscriptionRunners }, context);
}

export async function compactRuntimeSubscriptionLedgers(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    subscriptionRunners: readonly ContextSubscriptionRunner[];
  }>,
): Promise<number> {
  const poolsByContextName = new Map(runtime.mountedContexts.map((entry) => [entry.contextName, entry.pool]));
  let compacted = 0;

  for (const runner of runtime.subscriptionRunners) {
    const pool = poolsByContextName.get(runner.targetContextName);
    if (!pool) {
      continue;
    }
    const checkpoint = await loadSubscriptionCheckpoint(pool, runner.checkpointKey);
    if (!checkpoint) {
      continue;
    }
    await compactSubscriptionApplicationLedger(pool, runner.checkpointKey, checkpoint);
    compacted += 1;
  }

  return compacted;
}

export async function summarizeRuntimeSubscriptionLedgers(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    subscriptionRunners: readonly ContextSubscriptionRunner[];
  }>,
): Promise<readonly SubscriptionLedgerMetrics[]> {
  const poolsByContextName = new Map(runtime.mountedContexts.map((entry) => [entry.contextName, entry.pool]));
  const metrics: SubscriptionLedgerMetrics[] = [];

  for (const runner of runtime.subscriptionRunners) {
    const pool = poolsByContextName.get(runner.targetContextName);
    if (!pool) {
      continue;
    }

    const result = await pool.query<
      Readonly<{
        applied_rows: string | number | bigint;
        started_rows: string | number | bigint;
        poison_rows: string | number | bigint;
        transient_rows: string | number | bigint;
        oldest_started_at: string | Date | null;
      }>
    >(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'applied') AS applied_rows,
         COUNT(*) FILTER (WHERE status = 'started') AS started_rows,
         COUNT(*) FILTER (WHERE status = 'poison') AS poison_rows,
         COUNT(*) FILTER (WHERE status = 'transient') AS transient_rows,
         MIN(started_at) FILTER (WHERE status = 'started') AS oldest_started_at
       FROM event_subscription_applications
       WHERE projection_key = $1`,
      [runner.checkpointKey],
    );
    const row = result.rows[0];
    metrics.push({
      projectionKey: runner.checkpointKey,
      targetContextName: runner.targetContextName,
      appliedRows: String(row?.applied_rows ?? "0"),
      startedRows: String(row?.started_rows ?? "0"),
      poisonRows: String(row?.poison_rows ?? "0"),
      transientRows: String(row?.transient_rows ?? "0"),
      oldestStartedAt: row?.oldest_started_at ? new Date(row.oldest_started_at).toISOString() : null,
    });
  }

  return metrics;
}
