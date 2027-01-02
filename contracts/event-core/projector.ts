import type { GlobalPosition, StreamId, StreamVersion } from "./storage";
import type { TransportEvent, TransportEventPayload, TypedTransportEvent } from "./transport";

export type ProjectionErrorPolicy = "strict-per-stream" | "global-strict";

export type ProjectionFailureKind = "poison" | "transient";

export type ProjectionRunState = "running" | "caught-up" | "degraded";

export type ProjectionPoisonState = "blocked" | "retrying" | "resolved" | "ignored";

export type ProjectionBlockedStreamState = "blocked" | "retrying" | "resolved";

export type ProjectionErrorSummary = Readonly<{
  blockedStreamCount: number;
  poisonEventCount: number;
}>;

export type ProjectionBlockedStream = Readonly<{
  projectionKey: string;
  streamId: StreamId;
  firstBlockedGlobalPosition: GlobalPosition;
  firstBlockedStreamVersion: StreamVersion;
  lastSeenGlobalPosition: GlobalPosition;
  deferredEventCount: number;
  state: ProjectionBlockedStreamState;
}>;

export type ProjectionPoisonEvent = Readonly<{
  projectionKey: string;
  eventId: string;
  projectionName: string;
  projectionKind: "projector" | "subscription";
  targetContextName: string | null;
  sourceContextName: string | null;
  projectionRevision: number | null;
  subscriptionVersion: number | null;
  streamId: StreamId;
  streamVersion: StreamVersion;
  eventType: string;
  globalPosition: GlobalPosition;
  failureKind: ProjectionFailureKind;
  errorMessage: string;
  errorStack: string | null;
  state: ProjectionPoisonState;
  retryCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}>;

export type RecordProjectionPoisonEventInput = Readonly<{
  projectionKey: string;
  projectionName: string;
  projectionKind: "projector" | "subscription";
  targetContextName?: string | null;
  sourceContextName?: string | null;
  projectionRevision?: number | null;
  subscriptionVersion?: number | null;
  streamId: StreamId;
  streamVersion: StreamVersion;
  eventId: string;
  eventType: string;
  globalPosition: GlobalPosition;
  failureKind: ProjectionFailureKind;
  errorMessage: string;
  errorStack?: string | null;
}>;

export type RecordProjectionDeferredEventInput = Readonly<{
  projectionKey: string;
  streamId: StreamId;
  streamVersion: StreamVersion;
  globalPosition: GlobalPosition;
}>;

export type ProjectionCheckpointStore = Readonly<{
  loadCheckpoint: (projectionName: string) => Promise<GlobalPosition>;
  saveCheckpoint: (projectionName: string, globalPosition: GlobalPosition) => Promise<void>;
  loadBlockedStream?: (projectionKey: string, streamId: StreamId) => Promise<ProjectionBlockedStream | null>;
  recordPoisonEvent?: (input: RecordProjectionPoisonEventInput) => Promise<void>;
  recordDeferredBlockedStreamEvent?: (input: RecordProjectionDeferredEventInput) => Promise<void>;
  loadProjectionErrorSummary?: (projectionKey: string) => Promise<ProjectionErrorSummary>;
  listBlockedStreams?: (projectionKey: string) => Promise<readonly ProjectionBlockedStream[]>;
  listPoisonEvents?: (projectionKey: string, limit?: number) => Promise<readonly ProjectionPoisonEvent[]>;
  markBlockedStreamRetrying?: (projectionKey: string, streamId: StreamId) => Promise<void>;
  resolveBlockedStream?: (projectionKey: string, streamId: StreamId) => Promise<void>;
  clearProjectionErrors?: (projectionKey: string) => Promise<void>;
}>;

export type ProjectorHandlerContext = Readonly<{
  db?: {
    query: <Row = Record<string, unknown>>(
      text: string,
      values?: readonly unknown[],
    ) => Promise<Readonly<{ rows: readonly Row[]; rowCount?: number | null }>>;
  };
  throwIfLeaseLost?: () => void;
  /** Complete public-fact prefix of this invocation's source stream, through its triggering event. */
  readSourceStreamHistory?: () => Promise<readonly Readonly<TransportEvent>[]>;
  /**
   * Whether the source context's projection with this checkpoint key has applied this invocation's
   * triggering event. It reads the source context's own storage, which a cross-context handler's
   * `db` cannot see.
   */
  hasSourceProjectionApplied?: (projectionKey: string) => Promise<boolean>;
}>;

export type EventPayloadMap = Readonly<Record<string, TransportEventPayload>>;

export type ProjectorHandler<
  TPayload extends TransportEventPayload = TransportEventPayload,
  TEventType extends string = string,
> = (event: Readonly<TypedTransportEvent<TPayload, TEventType>>, context?: ProjectorHandlerContext) => Promise<void>;

export type ProjectorHandlerMap = Readonly<Record<string, ProjectorHandler>>;

export type TypedProjectorHandlerMap<TEventPayloads extends EventPayloadMap> = Readonly<{
  [TEventType in keyof TEventPayloads & string]?: ProjectorHandler<TEventPayloads[TEventType], TEventType>;
}>;

export function defineProjectorHandlers<TEventPayloads extends EventPayloadMap>(
  handlers: TypedProjectorHandlerMap<TEventPayloads>,
): ProjectorHandlerMap {
  const untypedHandlers: Record<string, ProjectorHandler> = {};
  for (const [eventType, handler] of Object.entries(handlers)) {
    if (handler) {
      untypedHandlers[eventType] = handler as ProjectorHandler;
    }
  }
  return untypedHandlers;
}

export type TransactionalProjectorHandlerContext = Readonly<
  ProjectorHandlerContext & {
    db: NonNullable<ProjectorHandlerContext["db"]>;
  }
>;

export type TransactionalProjectorHandler<
  TPayload extends TransportEventPayload = TransportEventPayload,
  TEventType extends string = string,
> = (
  event: Readonly<TypedTransportEvent<TPayload, TEventType>>,
  context: TransactionalProjectorHandlerContext,
) => Promise<void>;

export type TransactionalProjectorHandlerMap<TEventPayloads extends EventPayloadMap = EventPayloadMap> = Readonly<{
  [TEventType in keyof TEventPayloads & string]?: TransactionalProjectorHandler<TEventPayloads[TEventType], TEventType>;
}>;

export function createTransactionalProjectorHandlerMap<TEventPayloads extends EventPayloadMap = EventPayloadMap>(
  handlers: TransactionalProjectorHandlerMap<TEventPayloads>,
): ProjectorHandlerMap {
  return Object.fromEntries(
    Object.entries(handlers).map(([eventType, handler]) => [
      eventType,
      async (event, context) => {
        if (!context?.db) {
          throw new Error(
            `Projection handler for event '${eventType}' requires the transaction-scoped projection database.`,
          );
        }

        await handler(event, { ...context, db: context.db });
      },
    ]),
  );
}

export function resolveProjectionDb<TDb>(context: ProjectorHandlerContext | undefined, fallbackDb: TDb): TDb {
  return (context?.db as TDb | undefined) ?? fallbackDb;
}

export type ProjectorRunResult = Readonly<{
  processed: number;
  lastGlobalPosition: GlobalPosition;
  state?: ProjectionRunState;
  blockedStreams?: number;
  poisonEvents?: number;
}>;

export type ProjectionRunContext = Readonly<{
  ownerId?: string;
  fencingToken?: string;
  operationId?: string;
  signal?: AbortSignal;
  idleInTransactionSessionTimeoutMs?: number;
  transactionTimeoutMs?: number;
  statementTimeoutMs?: number;
  throwIfLeaseLost?: () => void;
  /**
   * The run says that from here on it waits for its turn outside this process and uses no
   * pooled connection until it has had it, so its loop may start the next runner.
   */
  waiting?: () => void;
  /**
   * Force idle checkpoint fast-forwards to persist immediately, bypassing the
   * steady-state gap/heartbeat throttle. Used by one-time drains (for example
   * host bootstrap seeding) that must leave every subscription fully settled at
   * its source head, even when only a small tail of non-subscribed source events
   * remains.
   */
  settleIdleCheckpoints?: boolean;
}>;

export type ProjectionHandlerSet = Readonly<{
  projectionName: string;
  handlers: ProjectorHandlerMap;
  /**
   * For a projection of its own context's events: a read that names an event counts it as seen once the
   * application ledger has it as applied, before the checkpoint has passed it. Nothing applies it in the
   * request; native hosts and their fixtures know the setting by this name.
   */
  inlineApply?: boolean;
  batchSize?: number;
  checkpointBatchSize?: number;
  eventTypes?: readonly string[];
  streamPrefixes?: readonly string[] | undefined;
  errorPolicy?: ProjectionErrorPolicy;
  /** Only the native projection host applies it: it names its event types and has no handlers here. */
  nativeHost?: boolean;
}>;

export type ProjectionHandlerSetConfig = Omit<ProjectionHandlerSet, "projectionName"> &
  Readonly<{
    projectionName: string;
  }>;

export function createProjectionHandlerSet(config: ProjectionHandlerSetConfig): ProjectionHandlerSet {
  const batchSize = assertPositiveInteger(config.batchSize ?? 100, "batchSize");
  const checkpointBatchSize = assertPositiveInteger(config.checkpointBatchSize ?? batchSize, "checkpointBatchSize");
  if (
    config.nativeHost === true &&
    (!config.eventTypes?.length || Object.keys(config.handlers).length > 0 || config.inlineApply === true)
  )
    throw new Error(
      `Projection '${config.projectionName}' of the native host must name its event types and register no handlers.`,
    );
  return {
    projectionName: config.projectionName,
    handlers: config.handlers,
    inlineApply: config.inlineApply ?? false,
    batchSize,
    checkpointBatchSize,
    eventTypes: config.eventTypes ?? Object.keys(config.handlers).sort(),
    streamPrefixes: config.streamPrefixes,
    errorPolicy: config.errorPolicy ?? "strict-per-stream",
    ...(config.nativeHost === true ? { nativeHost: true } : {}),
  };
}

export function createTransientProjectionError(message: string, options?: ErrorOptions): Error {
  const error = new Error(message, options) as Error & { projectionFailureKind: ProjectionFailureKind };
  error.projectionFailureKind = "transient";
  return error;
}

export function isTransientProjectionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "projectionFailureKind" in error &&
    (error as { projectionFailureKind?: unknown }).projectionFailureKind === "transient"
  );
}

const PROJECTION_TRANSACTION_BUDGET_EXCEEDED_MARKER = "projectionTransactionBudgetExceeded";

/**
 * A projection transaction that could not finish within its idle/statement/wall
 * budget. Modelled as a transient failure (retryable) but tagged distinctly so
 * the subscription runner can recognise a *deterministic* budget overrun — the
 * same event with the same fan-out will overrun again — and escalate a single
 * event that can never fit its budget, instead of re-reading it forever.
 */
export function createProjectionTransactionBudgetExceededError(message: string, options?: ErrorOptions): Error {
  const error = createTransientProjectionError(message, options) as Error & {
    [PROJECTION_TRANSACTION_BUDGET_EXCEEDED_MARKER]: true;
  };
  error[PROJECTION_TRANSACTION_BUDGET_EXCEEDED_MARKER] = true;
  return error;
}

export function isProjectionTransactionBudgetExceededError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    PROJECTION_TRANSACTION_BUDGET_EXCEEDED_MARKER in error &&
    (error as Record<string, unknown>)[PROJECTION_TRANSACTION_BUDGET_EXCEEDED_MARKER] === true
  );
}

function assertPositiveInteger(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive integer.`);
  }

  return value;
}
