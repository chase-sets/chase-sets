import { SCHEMA_MIGRATIONS_TABLE } from "@chase-sets/bounded-context-runtime";
import { assertPgCommitted, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createInternalId } from "@chase-sets/primitives/typed-ids";
import { platformUcpRuntimeSchemaSql } from "./ucp";
import { platformWorkSignalStoreSchemaSql } from "./work-signal-store";
import { evidenceWindowProviderWriteSchemaSql } from "./evidence-window-provider-write";
export { createPostgresEvidenceWindowProviderWrite } from "./evidence-window-provider-write";
import {
  createPostgresWorkSignalWaiter,
  emitPostgresWorkSignalNotification,
  type PostgresWorkSignalNotification,
} from "./work-signal-composite";
import type { RuntimeLifecycleRegistry } from "./runtime-lifecycle";
import { createPostgresWorkerLeasePort, type PlatformLease, type WorkerLeasePort } from "./worker-lease";

export type { PlatformLease } from "./worker-lease";

export {
  createEvidenceWindowCorrelation,
  createNullEvidenceWindowCorrelation,
  createPostgresEvidenceWindowRegistration,
  EvidenceWindowRegistrationError,
  type EvidenceWindowCorrelation,
  type EvidenceWindowCurrent,
  type EvidenceWindowRegistration,
  type EvidenceWindowRegistrationErrorCode,
} from "./evidence-window-registration";

const DEFAULT_PROJECTION_OPERATION_LIMIT = 50;
const PROJECTION_OPERATION_NOTIFY_CHANNEL = "platform_projection_operation_events";
const PROJECTION_OPERATION_WORK_SIGNAL_KIND = "projection-operation.event";
const MINUTE_MS = 60 * 1_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
export const ACTIVE_WORKER_HEARTBEAT_MAX_AGE_MS = MINUTE_MS;
export const EXPIRED_WORKER_HEARTBEAT_MAX_AGE_MS = 10 * MINUTE_MS;
export const WORKER_HEARTBEAT_DIAGNOSTIC_WINDOW_MS = 7 * DAY_MS;
export const DEFAULT_EXPIRED_WORKER_HEARTBEAT_DIAGNOSTIC_LIMIT = 100;
export const DEFAULT_PROJECTION_OPERATION_MAX_ATTEMPTS = 5;
export const DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_MAX_MS = 600_000;
/**
 * How old a `running` operation without any claim expiry must be before the
 * bootstrap reaper requeues it. Every live claim carries a `claimed_until`
 * horizon (claim and progress writes always set it), so a running row with a
 * NULL claim expiry is an invariant-broken ghost — but the deadline stays far
 * above any claim TTL so a mid-rolling-deploy writer can never be raced.
 */
export const DEFAULT_PROJECTION_OPERATION_STALE_CLAIM_DEADLINE_MS = 600_000;

function normalizeProjectionOperationMaxAttempts(value: number | undefined): number {
  return Number.isFinite(value) && (value as number) >= 1
    ? Math.floor(value as number)
    : DEFAULT_PROJECTION_OPERATION_MAX_ATTEMPTS;
}

function normalizeProjectionOperationBackoffMs(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value as number) >= 0 ? Math.floor(value as number) : fallback;
}

export const platformControlPlaneSchemaSql = `
CREATE TABLE IF NOT EXISTS evidence_window (
  window_id text PRIMARY KEY CHECK (window_id ~ '^[0-9a-f]{32}$'),
  state text NOT NULL CHECK (state IN ('open', 'closed')),
  opened_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  retention_seconds integer NOT NULL CHECK (retention_seconds BETWEEN 3600 AND 82800),
  closed_at timestamptz NULL,
  observed_mode text NOT NULL CHECK (observed_mode = 'test'),
  version integer NOT NULL CHECK (version >= 1),
  CHECK (expires_at = opened_at + (retention_seconds * interval '1 second')),
  CHECK (
    (state = 'open' AND closed_at IS NULL)
    OR (state = 'closed' AND closed_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS evidence_window_single_open_idx
  ON evidence_window ((true))
  WHERE state = 'open';

${evidenceWindowProviderWriteSchemaSql}

CREATE TABLE IF NOT EXISTS platform_control_leases (
  lease_name text PRIMARY KEY,
  owner_id text NOT NULL,
  fencing_token bigint NOT NULL CHECK (fencing_token >= 1),
  expires_at timestamptz NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  acquired_at timestamptz NOT NULL,
  renewed_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS platform_control_leases_expires_at_idx
  ON platform_control_leases (expires_at);

CREATE TABLE IF NOT EXISTS platform_control_lease_fencing_tokens (
  lease_name text PRIMARY KEY,
  fencing_token bigint NOT NULL CHECK (fencing_token >= 1),
  updated_at timestamptz NOT NULL
);

INSERT INTO platform_control_lease_fencing_tokens (
  lease_name,
  fencing_token,
  updated_at
)
SELECT lease_name, fencing_token, now()
FROM platform_control_leases
ON CONFLICT (lease_name)
DO UPDATE SET
  fencing_token = GREATEST(
    platform_control_lease_fencing_tokens.fencing_token,
    EXCLUDED.fencing_token
  ),
  updated_at = now();

CREATE TABLE IF NOT EXISTS platform_worker_heartbeats (
  worker_id text PRIMARY KEY,
  worker_kind text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL,
  heartbeat_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS platform_worker_heartbeats_heartbeat_at_worker_id_idx
  ON platform_worker_heartbeats (heartbeat_at, worker_id);

CREATE TABLE IF NOT EXISTS platform_worker_quiesces (
  worker_kind text PRIMARY KEY,
  quiesced_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_runner_statuses (
  runner_name text PRIMARY KEY,
  runner_kind text NOT NULL,
  owner_id text,
  fencing_token bigint,
  state text NOT NULL,
  last_processed integer NOT NULL DEFAULT 0,
  last_error text,
  last_ran_at timestamptz,
  updated_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_projection_status_snapshots (
  projection_key text PRIMARY KEY,
  target_context_name text NOT NULL,
  projection_name text NOT NULL,
  runner_name text NOT NULL,
  owner_id text NOT NULL,
  fencing_token bigint,
  status jsonb NOT NULL,
  updated_at timestamptz NOT NULL
);

ALTER TABLE platform_projection_status_snapshots
  ADD COLUMN IF NOT EXISTS fencing_token bigint;

CREATE INDEX IF NOT EXISTS platform_projection_status_snapshots_updated_at_idx
  ON platform_projection_status_snapshots (updated_at DESC);

INSERT INTO platform_control_lease_fencing_tokens (
  lease_name,
  fencing_token,
  updated_at
)
SELECT seed.lease_name, max(seed.fencing_token), now()
FROM (
  SELECT runner_kind || ':' || runner_name AS lease_name, fencing_token
  FROM platform_runner_statuses
  WHERE fencing_token IS NOT NULL
  UNION ALL
  SELECT 'projection-group:' || runner_name AS lease_name, fencing_token
  FROM platform_projection_status_snapshots
  WHERE fencing_token IS NOT NULL
) AS seed
GROUP BY seed.lease_name
ON CONFLICT (lease_name)
DO UPDATE SET
  fencing_token = GREATEST(
    platform_control_lease_fencing_tokens.fencing_token,
    EXCLUDED.fencing_token
  ),
  updated_at = now();

CREATE TABLE IF NOT EXISTS platform_projection_operations (
  operation_id text PRIMARY KEY,
  operation_kind text NOT NULL CHECK (
    operation_kind IN ('rebuild-projection-group', 'rebuild-context', 'retry-blocked-stream', 'replay-stream')
  ),
  state text NOT NULL CHECK (
    state IN ('queued', 'running', 'succeeded', 'failed', 'cancel_requested', 'cancelled')
  ),
  context_name text NOT NULL,
  projection_name text NULL,
  projection_key text NULL,
  stream_id text NULL,
  requested_by_user_id text NULL,
  requested_by_account_id text NULL,
  claim_owner_id text NULL,
  claim_fencing_token bigint NULL,
  claimed_until timestamptz NULL,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_eligible_at timestamptz NOT NULL DEFAULT now(),
  event_sequence integer NOT NULL DEFAULT 0 CHECK (event_sequence >= 0),
  progress jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb NULL,
  error jsonb NULL,
  requested_at timestamptz NOT NULL,
  started_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  completed_at timestamptz NULL
);

-- Backfill compatibility columns onto pre-existing operations tables BEFORE any
-- index that references them. On a fresh database the columns already exist from
-- the CREATE TABLE above and these ALTERs are no-ops; on an upgraded database the
-- CREATE TABLE is a no-op and these ALTERs add the columns (charging every
-- existing row a zero attempt budget and an immediate next_eligible_at horizon)
-- so the claimable index below can be built. Reordering these after the index
-- creation regresses to issue #4599's staging bootstrap failure ("column
-- next_eligible_at does not exist"). Keep ADD COLUMN before CREATE INDEX.
ALTER TABLE platform_projection_operations
  ADD COLUMN IF NOT EXISTS event_sequence integer NOT NULL DEFAULT 0;

ALTER TABLE platform_projection_operations
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;

ALTER TABLE platform_projection_operations
  ADD COLUMN IF NOT EXISTS next_eligible_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS platform_projection_operations_state_requested_idx
  ON platform_projection_operations (state, requested_at ASC);

CREATE INDEX IF NOT EXISTS platform_projection_operations_claimable_idx
  ON platform_projection_operations (state, next_eligible_at ASC, requested_at ASC);

CREATE INDEX IF NOT EXISTS platform_projection_operations_target_idx
  ON platform_projection_operations (context_name, projection_name, requested_at DESC);

CREATE INDEX IF NOT EXISTS platform_projection_operations_actor_requested_idx
  ON platform_projection_operations (requested_by_user_id, requested_at DESC);

CREATE INDEX IF NOT EXISTS platform_projection_operations_retention_idx
  ON platform_projection_operations (completed_at)
  WHERE state IN ('succeeded', 'failed', 'cancelled');

CREATE TABLE IF NOT EXISTS platform_projection_operation_events (
  operation_id text NOT NULL REFERENCES platform_projection_operations(operation_id) ON DELETE CASCADE,
  sequence integer NOT NULL CHECK (sequence >= 1),
  event_name text NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (operation_id, sequence)
);

CREATE INDEX IF NOT EXISTS platform_projection_operation_events_lookup_idx
  ON platform_projection_operation_events (operation_id, sequence);

CREATE INDEX IF NOT EXISTS platform_projection_operation_events_retention_idx
  ON platform_projection_operation_events (created_at);

CREATE TABLE IF NOT EXISTS platform_realtime_stream_leases (
  lease_id text PRIMARY KEY,
  connection_key text NOT NULL,
  expires_at timestamptz NOT NULL,
  acquired_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS platform_realtime_stream_leases_connection_key_idx
  ON platform_realtime_stream_leases (connection_key);

CREATE INDEX IF NOT EXISTS platform_realtime_stream_leases_expires_at_idx
  ON platform_realtime_stream_leases (expires_at);

CREATE INDEX IF NOT EXISTS platform_realtime_stream_leases_connection_expires_idx
  ON platform_realtime_stream_leases (connection_key, expires_at);

CREATE TABLE IF NOT EXISTS platform_realtime_stream_counters (
  counter_key text PRIMARY KEY,
  active_count integer NOT NULL DEFAULT 0 CHECK (active_count >= 0),
  updated_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_scheduled_runners (
  runner_name text PRIMARY KEY,
  interval_ms integer NOT NULL CHECK (interval_ms > 0),
  next_run_at timestamptz NOT NULL,
  last_started_at timestamptz NULL,
  last_completed_at timestamptz NULL,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS platform_scheduled_runners_next_run_idx
  ON platform_scheduled_runners (next_run_at);

CREATE TABLE IF NOT EXISTS platform_projection_wake_relay_cursors (
  source_context_name text PRIMARY KEY,
  last_fanout_position bigint NOT NULL CHECK (last_fanout_position >= 0),
  last_required_cursor text,
  owner_id text NOT NULL,
  fencing_token bigint NOT NULL CHECK (fencing_token >= 1),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS platform_projection_wake_relay_cursors_updated_at_idx
  ON platform_projection_wake_relay_cursors (updated_at DESC);

${platformWorkSignalStoreSchemaSql}

${platformUcpRuntimeSchemaSql}
`;

export type ProjectionOperationKind =
  | "rebuild-projection-group"
  | "rebuild-context"
  | "retry-blocked-stream"
  | "replay-stream";

export type ProjectionOperationState = "queued" | "running" | "succeeded" | "failed" | "cancel_requested" | "cancelled";

export type ProjectionOperationRecord = Readonly<{
  operationId: string;
  operationKind: ProjectionOperationKind;
  state: ProjectionOperationState;
  contextName: string;
  projectionName: string | null;
  projectionKey: string | null;
  streamId: string | null;
  requestedByUserId: string | null;
  requestedByAccountId: string | null;
  claimOwnerId: string | null;
  claimFencingToken: string | null;
  claimedUntil: string | null;
  attemptCount: number;
  nextEligibleAt: string;
  progress: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: Record<string, unknown> | null;
  requestedAt: string;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
}>;

export type ProjectionOperationEvent = Readonly<{
  sequence: number;
  eventName: "status";
  operation: ProjectionOperationRecord;
  createdAt: string;
}>;

export type ProjectionOperationListFilter = Readonly<{
  limit?: number;
  contextName?: string;
  projectionName?: string;
  state?: ProjectionOperationState;
  requestedByUserId?: string;
}>;

export type ProjectionOperationSummary = Readonly<{
  queuedCount: string;
  runningCount: string;
  failedCount: string;
  cancelRequestedCount: string;
  oldestQueuedAt: string | null;
  oldestRunningAt: string | null;
  averageDurationMs: string | null;
}>;

export type ProjectionWakeRelayCursorRecord = Readonly<{
  sourceContextName: string;
  lastFanOutPosition: bigint;
  lastRequiredCursor: string | null;
  ownerId: string;
  fencingToken: string;
  metadata: Record<string, unknown>;
  updatedAt: string;
}>;

export type PlatformControlPlane = WorkerLeasePort &
  Readonly<{
    bootstrap: () => Promise<void>;
    stop?: () => Promise<void>;
    heartbeatWorker: (
      input: Readonly<{
        workerId: string;
        workerKind: string;
        metadata?: Record<string, unknown>;
      }>,
    ) => Promise<void>;
    recordRunnerStatus: (
      input: Readonly<{
        runnerName: string;
        runnerKind: string;
        state: "idle" | "running" | "caught-up" | "degraded" | "error" | "skipped";
        ownerId?: string;
        fencingToken?: string;
        lastProcessed?: number;
        lastError?: string | null;
      }>,
    ) => Promise<void>;
    recordProjectionStatusSnapshot: (
      input: Readonly<{
        projectionKey: string;
        targetContextName: string;
        projectionName: string;
        runnerName: string;
        ownerId: string;
        fencingToken?: string;
        status: Record<string, unknown>;
      }>,
    ) => Promise<void>;
    listProjectionStatusSnapshots: () => Promise<readonly Record<string, unknown>[]>;
    listWorkerHeartbeats: () => Promise<readonly Record<string, unknown>[]>;
    readWorkerHeartbeatHistory: () => Promise<WorkerHeartbeatHistorySnapshot>;
    listRunnerStatuses: () => Promise<readonly Record<string, unknown>[]>;
    listLeases: () => Promise<readonly Record<string, unknown>[]>;
    enqueueProjectionOperation: (
      input: Readonly<{
        operationKind: ProjectionOperationKind;
        contextName: string;
        projectionName?: string | null;
        projectionKey?: string | null;
        streamId?: string | null;
        requestedByUserId?: string | null;
        requestedByAccountId?: string | null;
        progress?: Record<string, unknown>;
      }>,
    ) => Promise<ProjectionOperationRecord>;
    claimProjectionOperation: (
      input: Readonly<{
        ownerId: string;
        claimTtlMs: number;
        operationKinds?: readonly ProjectionOperationKind[];
        maxAttempts?: number;
        retryBackoffBaseMs?: number;
        retryBackoffMaxMs?: number;
      }>,
    ) => Promise<ProjectionOperationRecord | null>;
    recordProjectionOperationProgress: (
      input: Readonly<{
        operationId: string;
        ownerId: string;
        fencingToken: string;
        claimTtlMs: number;
        progress: Record<string, unknown>;
      }>,
    ) => Promise<boolean>;
    completeProjectionOperation: (
      input: Readonly<{
        operationId: string;
        ownerId: string;
        fencingToken: string;
        result?: Record<string, unknown>;
      }>,
    ) => Promise<boolean>;
    failProjectionOperation: (
      input: Readonly<{
        operationId: string;
        ownerId: string;
        fencingToken: string;
        error: Record<string, unknown>;
        retryable?: boolean;
        /** With `retryable`: requeue at once without using up the attempt this claim charged. */
        refundAttempt?: boolean;
        retryBackoffBaseMs?: number;
        retryBackoffMaxMs?: number;
      }>,
    ) => Promise<boolean>;
    cancelProjectionOperation: (
      input: Readonly<{
        operationId: string;
        requestedByUserId?: string | null;
      }>,
    ) => Promise<boolean>;
    getProjectionOperation: (operationId: string) => Promise<ProjectionOperationRecord | null>;
    listProjectionOperationEvents: (
      operationId: string,
      afterSequence?: number,
    ) => Promise<readonly ProjectionOperationEvent[]>;
    waitForProjectionOperationEvents: (
      input: Readonly<{ operationId: string; signal?: AbortSignal; timeoutMs?: number }>,
    ) => Promise<void>;
    listProjectionOperations: (input?: ProjectionOperationListFilter) => Promise<readonly ProjectionOperationRecord[]>;
    summarizeProjectionOperations: (
      input?: Omit<ProjectionOperationListFilter, "limit">,
    ) => Promise<ProjectionOperationSummary>;
    claimScheduledRunner: (
      input: Readonly<{
        runnerName: string;
        intervalMs: number;
      }>,
    ) => Promise<boolean>;
    recordScheduledRunnerCompleted: (input: Readonly<{ runnerName: string }>) => Promise<void>;
    getProjectionWakeRelayCursor: (sourceContextName: string) => Promise<ProjectionWakeRelayCursorRecord | null>;
    listProjectionWakeRelayCursors: () => Promise<readonly ProjectionWakeRelayCursorRecord[]>;
    advanceProjectionWakeRelayCursor: (
      input: Readonly<{
        sourceContextName: string;
        lastFanOutPosition: bigint | number | string;
        lastRequiredCursor?: string | null;
        lease: PlatformLease;
        metadata?: Record<string, unknown>;
      }>,
    ) => Promise<ProjectionWakeRelayCursorRecord | null>;
  }>;

export type WorkerHeartbeatHistorySummary = Readonly<{
  activeOrStaleCount: number;
  expiredTotalCount: number;
  expiredWithinDiagnosticWindowCount: number;
  expiredReturnedCount: number;
  expiredTruncated: boolean;
  expiredDiagnosticLimit: number;
  diagnosticWindowMs: number;
}>;

export type WorkerHeartbeatHistorySnapshot = Readonly<{
  snapshotAt: string;
  workers: readonly Record<string, unknown>[];
  summary: WorkerHeartbeatHistorySummary;
}>;

type WorkerHeartbeatHistoryQueryRow = Readonly<{
  snapshot_at: Date | string;
  workers: unknown;
  active_or_stale_count: string | number;
  expired_total_count: string | number;
  expired_within_diagnostic_window_count: string | number;
  expired_returned_count: string | number;
}>;

type ProjectionOperationRow = Readonly<{
  operation_id: string;
  operation_kind: ProjectionOperationKind;
  state: ProjectionOperationState;
  context_name: string;
  projection_name: string | null;
  projection_key: string | null;
  stream_id: string | null;
  requested_by_user_id: string | null;
  requested_by_account_id: string | null;
  claim_owner_id: string | null;
  claim_fencing_token: string | number | bigint | null;
  claimed_until: Date | string | null;
  attempt_count: number | string;
  next_eligible_at: Date | string;
  progress: unknown;
  result: unknown;
  error: unknown;
  requested_at: Date | string;
  started_at: Date | string | null;
  updated_at: Date | string;
  completed_at: Date | string | null;
}>;

type ProjectionOperationEventRow = Readonly<{
  sequence: number | string;
  event_name: "status";
  snapshot: unknown;
  created_at: Date | string;
}>;

type ProjectionWakeRelayCursorRow = Readonly<{
  source_context_name: string;
  last_fanout_position: string | number | bigint;
  last_required_cursor: string | null;
  owner_id: string;
  fencing_token: string | number | bigint;
  metadata: unknown;
  updated_at: Date | string;
}>;

export type PlatformControlPlaneSchemaMigration = Readonly<{
  migrationId: string;
  description: string;
  statements: readonly string[];
}>;

// One-time control-database changes, recorded once in the schema migration ledger and
// never repeated as boot SQL. Rejected for the journal principal's write refusal: a
// row-level-security UPDATE policy, because `FOR SHARE` also evaluates UPDATE policies and
// would refuse the journal's own lock; and a NOLOGIN group-membership check, because
// creating the group needs CREATEROLE at every fleet boot.
export const platformControlPlaneSchemaMigrations: readonly PlatformControlPlaneSchemaMigration[] = [
  {
    migrationId: "20261020_evidence_window_journal_principal_write_refusal",
    description: "Refuse evidence_window writes by run-named staging evidence-window journal principals.",
    statements: [
      `CREATE OR REPLACE FUNCTION evidence_window_refuse_journal_principal_write() RETURNS trigger
LANGUAGE plpgsql AS $function$
BEGIN
  IF current_user ~ '^evidence_window_journal_[1-9][0-9]{0,19}_[1-9][0-9]{0,5}$' THEN
    RAISE EXCEPTION 'evidence-window-journal-principal-write-refused' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END
$function$`,
      "DROP TRIGGER IF EXISTS evidence_window_refuse_journal_principal_write ON evidence_window",
      `CREATE TRIGGER evidence_window_refuse_journal_principal_write
  BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON evidence_window
  FOR EACH STATEMENT EXECUTE FUNCTION evidence_window_refuse_journal_principal_write()`,
    ],
  },
  {
    // No runtime query of this release or the one before uses the table. The release before still creates it
    // at its own start, as every earlier one does, so a process of theirs that starts afterwards makes it
    // again, empty, and it is not dropped a second time.
    migrationId: "20270102_drop_projection_checkpoint_waiters",
    description: "Drop the projection checkpoint waiters table that nothing reads or writes.",
    statements: ["SET LOCAL lock_timeout = '5s'", "DROP TABLE IF EXISTS platform_projection_checkpoint_waiters"],
  },
];

const PLATFORM_CONTROL_SCHEMA_MIGRATION_LOCK = "platform-control-schema-migrations";

// One simple-protocol query per migration runs as one implicit transaction, so the
// ledger row commits only with every statement, and the advisory lock serializes
// concurrent fleet boots.
export function platformControlPlaneSchemaMigrationSql(migration: PlatformControlPlaneSchemaMigration): string {
  if (!/^\d{8}_[a-z0-9_]+$/.test(migration.migrationId)) {
    throw new Error(`Control-plane migration id '${migration.migrationId}' is invalid.`);
  }
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const statements = migration.statements.map((statement) => {
    if (statement.includes("$statement$"))
      throw new Error(`Control-plane migration ${migration.migrationId} is unquotable.`);
    return `    EXECUTE $statement$${statement}$statement$;`;
  });
  return `SELECT pg_advisory_xact_lock(hashtextextended(${literal(PLATFORM_CONTROL_SCHEMA_MIGRATION_LOCK)}, 0));
CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (
  migration_id text PRIMARY KEY,
  description text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = ${literal(migration.migrationId)}) THEN
${statements.join("\n")}
    INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (migration_id, description, applied_at)
    VALUES (${literal(migration.migrationId)}, ${literal(migration.description)}, now());
  END IF;
END
$migration$;`;
}

export async function bootstrapPlatformControlPlane(db: PgQueryable): Promise<void> {
  await db.query(platformControlPlaneSchemaSql);
  for (const migration of platformControlPlaneSchemaMigrations) {
    await db.query(platformControlPlaneSchemaMigrationSql(migration));
  }
  await reapStaleProjectionOperations(db);
}

/**
 * Records that no worker process of `workerKind` is running now. Only a bootstrap that the deployment
 * quiesce started after it confirmed zero worker pods may record it; every process started before this
 * moment has terminated.
 */
export async function recordWorkerQuiesce(db: PgQueryable, workerKind: string): Promise<void> {
  await db.query(
    `INSERT INTO platform_worker_quiesces (worker_kind, quiesced_at)
     VALUES ($1, now())
     ON CONFLICT (worker_kind)
     DO UPDATE SET quiesced_at = EXCLUDED.quiesced_at`,
    [workerKind],
  );
}

export type WorkerQuiesceCohortSnapshot = Readonly<{
  snapshotAt: string;
  /** The latest recorded quiesce of the worker kind, or null when none was ever recorded. */
  quiescedAt: string | null;
  /**
   * Every worker of the kind that started or heartbeated since the quiesce, whatever its age, and every
   * older one that owns an unexpired lease. `metadata.consumedEventTypes` lists only the asked event types
   * it reported, and is absent where the worker reported none in a list.
   */
  workers: readonly Record<string, unknown>[];
  /** The owner of every unexpired lease. */
  leaseOwnerIds: readonly string[];
}>;

type WorkerQuiesceCohortQueryRow = Readonly<{
  snapshot_at: Date | string;
  quiesced_at: Date | string | null;
  workers: unknown;
  lease_owner_ids: unknown;
}>;

/**
 * The latest quiesce of `workerKind` with the workers of that kind that decide whether `eventTypes` are read,
 * and every unexpired lease owner. Heartbeats are kept for days and each lists hundreds of event types, so
 * the database leaves out what cannot matter: this runs once for each command it admits.
 */
export async function readWorkerQuiesceCohort(
  db: PgQueryable,
  workerKind: string,
  eventTypes: readonly string[],
): Promise<WorkerQuiesceCohortSnapshot> {
  const result = await db.query<WorkerQuiesceCohortQueryRow>(
    `SELECT
       now() AS snapshot_at,
       (SELECT quiesced_at FROM platform_worker_quiesces WHERE worker_kind = $1) AS quiesced_at,
       COALESCE(
         (
           SELECT jsonb_agg(
             jsonb_build_object(
               'worker_id', heartbeat.worker_id,
               'started_at', heartbeat.started_at,
               'heartbeat_at', heartbeat.heartbeat_at,
               'metadata', CASE
                 WHEN jsonb_typeof(heartbeat.metadata -> 'consumedEventTypes') = 'array' THEN jsonb_build_object(
                   'consumedEventTypes',
                   (
                     SELECT COALESCE(jsonb_agg(consumed.event_type), '[]'::jsonb)
                     FROM jsonb_array_elements(heartbeat.metadata -> 'consumedEventTypes') AS consumed (event_type)
                     WHERE consumed.event_type <@ $2::jsonb
                   )
                 )
                 ELSE '{}'::jsonb
               END
             )
             ORDER BY heartbeat.started_at, heartbeat.worker_id
           )
           FROM platform_worker_heartbeats AS heartbeat
           WHERE heartbeat.worker_kind = $1
             AND (
               (
                 date_trunc('milliseconds', GREATEST(heartbeat.started_at, heartbeat.heartbeat_at)) < (
                   SELECT date_trunc('milliseconds', quiesced_at)
                   FROM platform_worker_quiesces
                   WHERE worker_kind = $1
                 )
               ) IS NOT TRUE
               OR heartbeat.worker_id IN (
                 SELECT lease.owner_id
                 FROM platform_control_leases AS lease
                 WHERE lease.expires_at > now()
               )
             )
         ),
         '[]'::jsonb
       ) AS workers,
       COALESCE(
         (
           SELECT jsonb_agg(DISTINCT lease.owner_id)
           FROM platform_control_leases AS lease
           WHERE lease.expires_at > now()
         ),
         '[]'::jsonb
       ) AS lease_owner_ids`,
    [workerKind, JSON.stringify(eventTypes)],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Worker quiesce cohort query did not return its snapshot row.");
  }

  const leaseOwnerIds =
    typeof row.lease_owner_ids === "string" ? (JSON.parse(row.lease_owner_ids) as unknown) : row.lease_owner_ids;
  if (!Array.isArray(leaseOwnerIds)) {
    throw new Error("Worker quiesce cohort query returned unreadable lease owners.");
  }

  return {
    snapshotAt: formatTimestamp(row.snapshot_at),
    quiescedAt: formatNullableTimestamp(row.quiesced_at),
    workers: readJsonRecordArray(row.workers),
    leaseOwnerIds: leaseOwnerIds.map((ownerId) => String(ownerId)),
  };
}

const STALE_PROJECTION_OPERATION_REAP_BATCH_LIMIT = 100;

/**
 * Requeues (or, for `cancel_requested`, cancels) every projection operation
 * that is marked in-flight but whose claim is dead: the claim expiry has
 * lapsed, or the claim expiry is NULL while the operation has been "running"
 * far longer than any claim TTL. The second shape is invariant-broken (claim
 * and progress writes always set `claimed_until`), yet legacy rows carrying it
 * are invisible to the executor's reclaim and dead-letter sweeps — both
 * compare `claimed_until <= now()`, which is NULL for them — so they sit
 * `running` forever while the queue behind them ages (ghost operations).
 *
 * Runs on every control-plane bootstrap (platform-api and platform-worker
 * boot), so existing ghost rows converge on the next deploy without manual
 * SQL even when no worker is alive to claim them. Each reap charges an
 * attempt (a claim was consumed by the lost writer) and parks the operation
 * behind the standard exponential backoff; the executor's dead-letter sweep
 * then quarantines any reaped operation that has exhausted its budget.
 * Actively claimed operations (`claimed_until > now()`) are never touched,
 * and locked rows are skipped, so a live executor is never raced.
 */
export async function reapStaleProjectionOperations(
  db: PgQueryable,
  options: Readonly<{
    staleClaimDeadlineMs?: number;
    retryBackoffBaseMs?: number;
    retryBackoffMaxMs?: number;
  }> = {},
): Promise<number> {
  const staleClaimDeadlineMs = normalizeProjectionOperationBackoffMs(
    options.staleClaimDeadlineMs,
    DEFAULT_PROJECTION_OPERATION_STALE_CLAIM_DEADLINE_MS,
  );
  const retryBackoffBaseMs = normalizeProjectionOperationBackoffMs(
    options.retryBackoffBaseMs,
    DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_BASE_MS,
  );
  const retryBackoffMaxMs = Math.max(
    retryBackoffBaseMs,
    normalizeProjectionOperationBackoffMs(options.retryBackoffMaxMs, DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_MAX_MS),
  );

  let reapedCount = 0;
  for (;;) {
    const result = await db.query<ProjectionOperationRow>(
      `WITH stale AS (
         SELECT operation_id
         FROM platform_projection_operations
         WHERE state IN ('running', 'cancel_requested')
           AND (
             claimed_until <= now()
             OR (
               claimed_until IS NULL
               AND COALESCE(started_at, updated_at) <= now() - ($1::text || ' milliseconds')::interval
             )
           )
         ORDER BY requested_at ASC
         LIMIT ${STALE_PROJECTION_OPERATION_REAP_BATCH_LIMIT}
         FOR UPDATE SKIP LOCKED
       )
       UPDATE platform_projection_operations AS operation
       SET state = CASE WHEN operation.state = 'cancel_requested' THEN 'cancelled' ELSE 'queued' END,
           claim_owner_id = NULL,
           claimed_until = NULL,
           attempt_count = operation.attempt_count + 1,
           next_eligible_at =
             now()
             + (
               LEAST(
                 $3::numeric,
                 $2::numeric * power(2::numeric, LEAST(GREATEST(operation.attempt_count, 0), 10))
               )::integer::text || ' milliseconds'
             )::interval,
           error = COALESCE(
               operation.error,
               jsonb_build_object('message', 'Projection operation claim was lost without a terminal write.')
             ) || jsonb_build_object('code', 'stale_claim_reaped'),
           completed_at = CASE
             WHEN operation.state = 'cancel_requested' THEN COALESCE(operation.completed_at, now())
             ELSE operation.completed_at
           END,
           updated_at = now()
       FROM stale
       WHERE operation.operation_id = stale.operation_id
       RETURNING ${projectionOperationColumns("operation")}`,
      [staleClaimDeadlineMs, retryBackoffBaseMs, retryBackoffMaxMs],
    );

    const reapedRows = result.rows ?? [];
    for (const row of reapedRows) {
      await appendProjectionOperationEvent(db, mapProjectionOperationRow(row));
    }
    reapedCount += reapedRows.length;

    if (reapedRows.length < STALE_PROJECTION_OPERATION_REAP_BATCH_LIMIT) {
      return reapedCount;
    }
  }
}

// A native receipt arrives after release. Lock the persistent high-water row,
// not the (now absent) lease, through publication of both status records.
export function createProjectionReceiptPublisher(db: PgQueryable) {
  return async (
    input: Readonly<{
      runnerName: string;
      ownerId: string;
      fencingToken: bigint;
      processed: number;
      status: import("@chase-sets/bounded-context-runtime").ContextProjectionGroupStatus;
    }>,
  ) => {
    const { runnerName, ownerId, fencingToken, processed, status } = input;
    const degraded = status.blockedStreamCount > 0 || status.poisonEventCount > 0;
    const result = await db.query(
      `WITH current_fence AS (
         SELECT fencing_token FROM platform_control_lease_fencing_tokens
         WHERE lease_name = 'projection-group:' || $1 AND fencing_token = $3::bigint
         FOR UPDATE
       ), recorded AS (
         INSERT INTO platform_runner_statuses
           (runner_name, runner_kind, owner_id, fencing_token, state, last_processed, last_error, last_ran_at, updated_at)
         SELECT $1, 'projection-group', $2, fencing_token, $4, $5, $6, now(), now() FROM current_fence
         ON CONFLICT (runner_name) DO UPDATE SET
           runner_kind=EXCLUDED.runner_kind, owner_id=EXCLUDED.owner_id, fencing_token=EXCLUDED.fencing_token,
           state=EXCLUDED.state, last_processed=EXCLUDED.last_processed, last_error=EXCLUDED.last_error,
           last_ran_at=now(), updated_at=now()
         WHERE platform_runner_statuses.fencing_token IS NULL
            OR platform_runner_statuses.fencing_token < EXCLUDED.fencing_token
         RETURNING fencing_token
       )
       INSERT INTO platform_projection_status_snapshots
         (projection_key, target_context_name, projection_name, runner_name, owner_id, fencing_token, status, updated_at)
       SELECT $1, $7, $8, $1, $2, fencing_token, $9::jsonb, now() FROM recorded
       ON CONFLICT (projection_key) DO UPDATE SET
         owner_id=EXCLUDED.owner_id, fencing_token=EXCLUDED.fencing_token, status=EXCLUDED.status, updated_at=now()
       WHERE platform_projection_status_snapshots.fencing_token IS NULL
          OR platform_projection_status_snapshots.fencing_token < EXCLUDED.fencing_token
       RETURNING fencing_token`,
      [
        runnerName,
        ownerId,
        String(fencingToken),
        degraded ? "degraded" : processed > 0 ? "running" : "caught-up",
        processed,
        degraded
          ? `Projection has ${status.blockedStreamCount} blocked stream(s) and ${status.poisonEventCount} poison event(s).`
          : null,
        status.targetContextName,
        status.projectionName,
        JSON.stringify(status),
      ],
    );
    return result.rows.length === 1;
  };
}

/** Whether an unexpired owner holds the projection group's lease, by the database clock. */
export function createProjectionLeaseProbe(db: PgQueryable) {
  return async (runnerName: string) => {
    const result = await db.query(
      `SELECT 1 FROM platform_control_leases
       WHERE lease_name = 'projection-group:' || $1 AND expires_at > now()`,
      [runnerName],
    );
    return result.rows.length > 0;
  };
}

/** Whether an owner other than this one holds a lease, by the database clock. */
export function createLeaseHeldByOtherProbe(db: PgQueryable) {
  return async (leaseName: string, ownerId: string) => {
    const result = await db.query(
      `SELECT 1 FROM platform_control_leases
       WHERE lease_name = $1 AND owner_id <> $2 AND expires_at > now()`,
      [leaseName, ownerId],
    );
    return result.rows.length > 0;
  };
}

/**
 * Whether a scheduled runner is due by the database clock; one never enrolled is.
 * It only spares a run that would find nothing to claim: the claim itself decides.
 */
export function createScheduledRunnerDueProbe(db: PgQueryable) {
  return async (runnerName: string) => {
    const result = await db.query(
      `SELECT 1 FROM platform_scheduled_runners
       WHERE runner_name = $1 AND next_run_at > now()`,
      [runnerName],
    );
    return result.rows.length === 0;
  };
}

/**
 * Which of these scheduled runners are due by the database clock, the one that has been due
 * longest first; one never enrolled is due before those. One whose lease another owner holds
 * is that owner's to run and is left out. A read that takes longer than `limitMs` fails, and the
 * next one waits for it instead of taking another connection.
 */
export function createDueScheduledRunnersRead(
  db: PgQueryable,
  ownerId: string,
  runners: readonly Readonly<{ name: string; leaseName: string }>[],
  limitMs = 5_000,
) {
  const names = runners.map(({ name }) => name);
  const leaseNames = runners.map(({ leaseName }) => leaseName);
  const read = async (): Promise<readonly string[]> => {
    const result = await db.query<{ name: string }>(
      `SELECT listed.name
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS listed (name, lease_name, place)
       LEFT JOIN platform_scheduled_runners AS scheduled ON scheduled.runner_name = listed.name
       WHERE (scheduled.next_run_at IS NULL OR scheduled.next_run_at <= now())
         AND NOT EXISTS (
           SELECT 1 FROM platform_control_leases AS held
           WHERE held.lease_name = listed.lease_name AND held.owner_id <> $3 AND held.expires_at > now()
         )
       ORDER BY scheduled.next_run_at NULLS FIRST, listed.place`,
      [names, leaseNames, ownerId],
    );
    return result.rows.map(({ name }) => name);
  };
  let reading: Promise<readonly string[]> | undefined;
  return async (): Promise<readonly string[]> => {
    reading ??= read().finally(() => (reading = undefined));
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      limit = setTimeout(() => reject(new Error("The due runners were not read in time.")), limitMs);
      limit.unref?.();
    });
    return Promise.race([reading, late]).finally(() => clearTimeout(limit));
  };
}

/**
 * Which of these runners should have begun a run already, and since how many seconds by the database clock, the
 * latest first. Only those with an interval of a minute or more: the others may begin no run while they have no work.
 * One that was never enrolled has no row and is not among them.
 */
export function createLateScheduledRunnersRead(db: PgQueryable, runnerNames: readonly string[]) {
  return async (): Promise<readonly Readonly<{ name: string; seconds: number }>[]> => {
    const result = await db.query<{ name: string; seconds: number }>(
      `SELECT runner_name AS name, EXTRACT(EPOCH FROM now() - next_run_at)::double precision AS seconds
       FROM platform_scheduled_runners
       WHERE runner_name = ANY($1::text[]) AND interval_ms >= 60000 AND next_run_at <= now()
       ORDER BY next_run_at, runner_name`,
      [runnerNames],
    );
    return result.rows;
  };
}

export function createPostgresPlatformControlPlane(
  db: PgTransactionalPool,
  options: Readonly<{
    lifecycle?: RuntimeLifecycleRegistry;
    /**
     * Direct (session-compatible) pool for projection-operation event LISTEN,
     * normally `PLATFORM_WORK_SIGNAL_DATABASE_URL`. Defaults to `db`; on a
     * transaction-pooled pool the waits poll instead of listening.
     * Issue: https://github.com/chase-sets/chase-sets/issues/12534
     */
    notificationWaiterPool?: PgTransactionalPool;
  }> = {},
): PlatformControlPlane {
  const projectionOperationWaiter = createProjectionOperationNotificationWaiter(options.notificationWaiterPool ?? db);
  const unregisterProjectionOperationWaiter = options.lifecycle?.register({
    name: "platform-control-plane.projection-operation-waiter",
    stop: () => projectionOperationWaiter.stop(),
  });
  const readWorkerHeartbeatHistory = async (): Promise<WorkerHeartbeatHistorySnapshot> => {
    const result = await db.query<WorkerHeartbeatHistoryQueryRow>(
      `WITH snapshot AS (
         SELECT statement_timestamp() AS snapshot_at
       ),
       classified AS (
         SELECT
           heartbeat.worker_id,
           heartbeat.worker_kind,
           heartbeat.metadata,
           heartbeat.started_at,
           heartbeat.heartbeat_at,
           snapshot.snapshot_at,
           CASE
             WHEN heartbeat.heartbeat_at >= snapshot.snapshot_at - ($1::bigint * interval '1 millisecond')
               THEN 'active_or_stale'
             ELSE 'expired'
           END AS history_state
         FROM platform_worker_heartbeats AS heartbeat
         CROSS JOIN snapshot
       ),
       recent_expired AS (
         SELECT worker_id, worker_kind, metadata, started_at, heartbeat_at, history_state
         FROM classified
         WHERE history_state = 'expired'
           AND heartbeat_at >= snapshot_at - ($2::bigint * interval '1 millisecond')
         ORDER BY heartbeat_at DESC, worker_id DESC
         LIMIT $3
       ),
       bounded_workers AS (
         SELECT worker_id, worker_kind, metadata, started_at, heartbeat_at, history_state
         FROM classified
         WHERE history_state = 'active_or_stale'
         UNION ALL
         SELECT worker_id, worker_kind, metadata, started_at, heartbeat_at, history_state
         FROM recent_expired
       )
       SELECT
         snapshot.snapshot_at,
         COALESCE(
           (
             SELECT jsonb_agg(
               to_jsonb(worker) - 'history_state'
               ORDER BY worker.heartbeat_at DESC, worker.worker_id DESC
             )
             FROM bounded_workers AS worker
           ),
           '[]'::jsonb
         ) AS workers,
         (SELECT count(*) FROM classified WHERE history_state = 'active_or_stale') AS active_or_stale_count,
         (SELECT count(*) FROM classified WHERE history_state = 'expired') AS expired_total_count,
         (
           SELECT count(*)
           FROM classified
           WHERE history_state = 'expired'
             AND heartbeat_at >= snapshot_at - ($2::bigint * interval '1 millisecond')
         ) AS expired_within_diagnostic_window_count,
         (SELECT count(*) FROM bounded_workers WHERE history_state = 'expired') AS expired_returned_count
       FROM snapshot`,
      [
        EXPIRED_WORKER_HEARTBEAT_MAX_AGE_MS,
        WORKER_HEARTBEAT_DIAGNOSTIC_WINDOW_MS,
        DEFAULT_EXPIRED_WORKER_HEARTBEAT_DIAGNOSTIC_LIMIT,
      ],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error("Worker heartbeat history query did not return its snapshot row.");
    }

    const expiredTotalCount = Number(row.expired_total_count);
    const expiredReturnedCount = Number(row.expired_returned_count);

    return {
      snapshotAt: formatTimestamp(row.snapshot_at),
      workers: readJsonRecordArray(row.workers),
      summary: {
        activeOrStaleCount: Number(row.active_or_stale_count),
        expiredTotalCount,
        expiredWithinDiagnosticWindowCount: Number(row.expired_within_diagnostic_window_count),
        expiredReturnedCount,
        expiredTruncated: expiredReturnedCount < expiredTotalCount,
        expiredDiagnosticLimit: DEFAULT_EXPIRED_WORKER_HEARTBEAT_DIAGNOSTIC_LIMIT,
        diagnosticWindowMs: WORKER_HEARTBEAT_DIAGNOSTIC_WINDOW_MS,
      },
    };
  };

  return {
    bootstrap: () => bootstrapPlatformControlPlane(db),
    stop: async () => {
      unregisterProjectionOperationWaiter?.();
      await projectionOperationWaiter.stop();
    },
    ...createPostgresWorkerLeasePort(db),
    heartbeatWorker: async (input) => {
      await db.query(
        `INSERT INTO platform_worker_heartbeats (
           worker_id,
           worker_kind,
           metadata,
           started_at,
           heartbeat_at
         ) VALUES ($1, $2, $3::jsonb, now(), now())
         ON CONFLICT (worker_id)
         DO UPDATE SET
           worker_kind = EXCLUDED.worker_kind,
           metadata = EXCLUDED.metadata,
           heartbeat_at = EXCLUDED.heartbeat_at`,
        [input.workerId, input.workerKind, JSON.stringify(input.metadata ?? {})],
      );
    },
    // The native host's asker of a job has a lease of its own, `native-job:<name>`, whose numbers do
    // not compare with those of the TypeScript runner's. So a row that its last holder has left for two
    // minutes takes the next one's, whatever its number.
    recordRunnerStatus: async (input) => {
      await db.query(
        `INSERT INTO platform_runner_statuses (
           runner_name,
           runner_kind,
           owner_id,
           fencing_token,
           state,
           last_processed,
           last_error,
           last_ran_at,
           updated_at
         ) VALUES ($1, $2, $3, $4::bigint, $5, $6, $7, now(), now())
         ON CONFLICT (runner_name)
         DO UPDATE SET
           runner_kind = EXCLUDED.runner_kind,
           owner_id = EXCLUDED.owner_id,
           fencing_token = EXCLUDED.fencing_token,
           state = EXCLUDED.state,
           last_processed = EXCLUDED.last_processed,
           last_error = EXCLUDED.last_error,
           last_ran_at = EXCLUDED.last_ran_at,
           updated_at = EXCLUDED.updated_at
         WHERE platform_runner_statuses.fencing_token IS NULL
            OR EXCLUDED.fencing_token IS NULL
            OR EXCLUDED.fencing_token >= platform_runner_statuses.fencing_token
            OR (EXCLUDED.runner_kind = 'job'
                AND platform_runner_statuses.updated_at < now() - interval '2 minutes')`,
        [
          input.runnerName,
          input.runnerKind,
          input.ownerId ?? null,
          input.fencingToken ?? null,
          input.state,
          input.lastProcessed ?? 0,
          input.lastError ?? null,
        ],
      );
    },
    recordProjectionStatusSnapshot: async (input) => {
      await db.query(
        `INSERT INTO platform_projection_status_snapshots (
           projection_key,
           target_context_name,
           projection_name,
           runner_name,
           owner_id,
           fencing_token,
           status,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::jsonb, now())
         ON CONFLICT (projection_key)
         DO UPDATE SET
           target_context_name = EXCLUDED.target_context_name,
           projection_name = EXCLUDED.projection_name,
           runner_name = EXCLUDED.runner_name,
           owner_id = EXCLUDED.owner_id,
           fencing_token = EXCLUDED.fencing_token,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at
         WHERE platform_projection_status_snapshots.fencing_token IS NULL
            OR EXCLUDED.fencing_token IS NULL
            OR EXCLUDED.fencing_token >= platform_projection_status_snapshots.fencing_token`,
        [
          input.projectionKey,
          input.targetContextName,
          input.projectionName,
          input.runnerName,
          input.ownerId,
          input.fencingToken ?? null,
          JSON.stringify(input.status),
        ],
      );
    },
    listProjectionStatusSnapshots: async () =>
      (
        await db.query(
          `SELECT projection_key, target_context_name, projection_name,
                runner_name, owner_id, fencing_token, status, updated_at
         FROM platform_projection_status_snapshots
         ORDER BY target_context_name, projection_name`,
        )
      ).rows,
    listWorkerHeartbeats: async () => (await readWorkerHeartbeatHistory()).workers,
    readWorkerHeartbeatHistory,
    listRunnerStatuses: async () =>
      (
        await db.query(
          `SELECT runner_name, runner_kind, owner_id, fencing_token, state,
                last_processed, last_error, last_ran_at, updated_at
         FROM platform_runner_statuses
         ORDER BY runner_name`,
        )
      ).rows,
    listLeases: async () =>
      (
        await db.query(
          `SELECT lease_name, owner_id, fencing_token, expires_at, metadata,
                acquired_at, renewed_at
         FROM platform_control_leases
         ORDER BY lease_name`,
        )
      ).rows,
    enqueueProjectionOperation: async (input) => {
      return runControlPlaneWrite(db, async (queryable) => {
        const target = [
          input.operationKind,
          input.contextName,
          input.projectionName ?? null,
          input.projectionKey ?? null,
          input.streamId ?? null,
        ];
        await queryable.query(PROJECTION_OPERATION_TARGET_LOCK_SQL, [JSON.stringify(target)]);
        const pending = await queryable.query<ProjectionOperationRow>(PENDING_PROJECTION_OPERATION_SQL, target);
        if (pending.rows[0]) {
          return mapProjectionOperationRow(pending.rows[0]);
        }

        const result = await queryable.query<ProjectionOperationRow>(
          `INSERT INTO platform_projection_operations (
           operation_id,
           operation_kind,
           state,
           context_name,
           projection_name,
           projection_key,
           stream_id,
           requested_by_user_id,
           requested_by_account_id,
           progress,
           requested_at,
           updated_at
         ) VALUES ($1, $2, 'queued', $3, $4, $5, $6, $7, $8, $9::jsonb, now(), now())
         RETURNING ${PROJECTION_OPERATION_COLUMNS}`,
          [
            createProjectionOperationId(),
            input.operationKind,
            input.contextName,
            input.projectionName ?? null,
            input.projectionKey ?? null,
            input.streamId ?? null,
            input.requestedByUserId ?? null,
            input.requestedByAccountId ?? null,
            JSON.stringify(input.progress ?? {}),
          ],
        );

        const operation = mapProjectionOperationRow(result.rows[0]);
        await appendProjectionOperationEvent(queryable, operation);

        return operation;
      });
    },
    claimProjectionOperation: async (input) => {
      const operationKinds = input.operationKinds?.length ? [...new Set(input.operationKinds)] : null;
      const maxAttempts = normalizeProjectionOperationMaxAttempts(input.maxAttempts);
      const retryBackoffBaseMs = normalizeProjectionOperationBackoffMs(
        input.retryBackoffBaseMs,
        DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_BASE_MS,
      );
      const retryBackoffMaxMs = Math.max(
        retryBackoffBaseMs,
        normalizeProjectionOperationBackoffMs(
          input.retryBackoffMaxMs,
          DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_MAX_MS,
        ),
      );
      return runControlPlaneWrite(db, async (queryable) => {
        // Dead-letter sweep: an operation that has burned its attempt budget
        // (including attempts that ended in a lost claim and were silently
        // reclaimed) must never be claimed again — otherwise one poisoned
        // operation at the head of the queue starves every younger operation
        // forever (issue #4496 recovery 7). The original error payload is
        // preserved so operators can see what the operation last said.
        const exhausted = await queryable.query<ProjectionOperationRow>(
          `WITH exhausted AS (
           SELECT operation_id
           FROM platform_projection_operations
           WHERE (
               state = 'queued'
               OR (
                 state = 'running'
                 AND (
                   claimed_until <= now()
                   OR (
                     claimed_until IS NULL
                     AND COALESCE(started_at, updated_at) <= now() - ($3::text || ' milliseconds')::interval
                   )
                 )
               )
             )
             AND attempt_count >= $2::integer
             AND ($1::text[] IS NULL OR operation_kind = ANY($1::text[]))
           ORDER BY requested_at ASC
           LIMIT 25
           FOR UPDATE SKIP LOCKED
         )
         UPDATE platform_projection_operations AS operation
         SET state = 'failed',
             error = COALESCE(
                 operation.error,
                 jsonb_build_object('message', 'Projection operation retry attempts were exhausted.')
               ) || jsonb_build_object('code', 'attempts_exhausted'),
             claim_owner_id = NULL,
             claimed_until = NULL,
             completed_at = COALESCE(operation.completed_at, now()),
             updated_at = now()
         FROM exhausted
         WHERE operation.operation_id = exhausted.operation_id
          RETURNING ${projectionOperationColumns("operation")}`,
          [operationKinds, maxAttempts, input.claimTtlMs],
        );
        for (const row of exhausted.rows) {
          await appendProjectionOperationEvent(queryable, mapProjectionOperationRow(row));
        }

        // Claim eligibility mirrors the durable-job store: expired running
        // claims are reclaimable, every claim counts an attempt, and the
        // eligibility horizon set here (claim TTL + exponential backoff) keeps
        // an operation that dies without a terminal write from hot-looping at
        // the head of the queue while younger operations proceed past it.
        // A running row whose claim expiry is NULL is an invariant-broken
        // ghost (claim and progress writes always set claimed_until): a
        // `claimed_until <= now()` comparison is NULL for it, so without the
        // explicit NULL arm the row is invisible to both this reclaim and the
        // dead-letter sweep forever (ghost operations). Once the
        // row is older than one claim TTL it is reclaimable like any other
        // expired claim.
        const result = await queryable.query<ProjectionOperationRow>(
          `WITH claimable AS (
           SELECT operation_id
           FROM platform_projection_operations
           WHERE (
               state = 'queued'
               OR (
                 state = 'running'
                 AND (
                   claimed_until <= now()
                   OR (
                     claimed_until IS NULL
                     AND COALESCE(started_at, updated_at) <= now() - ($2::text || ' milliseconds')::interval
                   )
                 )
               )
             )
             AND attempt_count < $4::integer
             AND next_eligible_at <= now()
             AND ($3::text[] IS NULL OR operation_kind = ANY($3::text[]))
           ORDER BY requested_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE platform_projection_operations AS operation
         SET state = 'running',
             claim_owner_id = $1,
             claim_fencing_token = COALESCE(operation.claim_fencing_token, 0) + 1,
             claimed_until = now() + ($2::text || ' milliseconds')::interval,
             attempt_count = operation.attempt_count + 1,
             next_eligible_at =
               now()
               + ($2::text || ' milliseconds')::interval
               + (
                 LEAST(
                   $6::numeric,
                   $5::numeric * power(2::numeric, LEAST(GREATEST(operation.attempt_count, 0), 10))
                 )::integer::text || ' milliseconds'
               )::interval,
             started_at = COALESCE(operation.started_at, now()),
             updated_at = now()
         FROM claimable
         WHERE operation.operation_id = claimable.operation_id
          RETURNING ${projectionOperationColumns("operation")}`,
          [input.ownerId, input.claimTtlMs, operationKinds, maxAttempts, retryBackoffBaseMs, retryBackoffMaxMs],
        );

        if (!result.rows[0]) {
          return null;
        }

        const operation = mapProjectionOperationRow(result.rows[0]);
        await appendProjectionOperationEvent(queryable, operation);

        return operation;
      });
    },
    recordProjectionOperationProgress: async (input) => {
      return runControlPlaneWrite(db, async (queryable) => {
        const result = await queryable.query<ProjectionOperationRow>(
          `UPDATE platform_projection_operations
         SET progress = $4::jsonb,
             claimed_until = now() + ($5::text || ' milliseconds')::interval,
             updated_at = now()
         WHERE operation_id = $1
           AND claim_owner_id = $2
           AND claim_fencing_token = $3::bigint
           AND state IN ('running', 'cancel_requested')
           AND claimed_until > now()
         RETURNING ${PROJECTION_OPERATION_COLUMNS}`,
          [input.operationId, input.ownerId, input.fencingToken, JSON.stringify(input.progress), input.claimTtlMs],
        );
        if (!result.rows[0]) {
          return false;
        }

        await appendProjectionOperationEvent(queryable, mapProjectionOperationRow(result.rows[0]));
        return true;
      });
    },
    completeProjectionOperation: async (input) => {
      return runControlPlaneWrite(db, async (queryable) => {
        const result = await queryable.query<ProjectionOperationRow>(
          `UPDATE platform_projection_operations
         SET state = CASE WHEN state = 'cancel_requested' THEN 'cancelled' ELSE 'succeeded' END,
             result = $4::jsonb,
             error = NULL,
             claimed_until = NULL,
             completed_at = now(),
             updated_at = now()
         WHERE operation_id = $1
           AND claim_owner_id = $2
           AND claim_fencing_token = $3::bigint
           AND state IN ('running', 'cancel_requested')
           AND claimed_until > now()
         RETURNING ${PROJECTION_OPERATION_COLUMNS}`,
          [input.operationId, input.ownerId, input.fencingToken, JSON.stringify(input.result ?? {})],
        );
        if (!result.rows[0]) {
          return false;
        }

        await appendProjectionOperationEvent(queryable, mapProjectionOperationRow(result.rows[0]));
        return true;
      });
    },
    failProjectionOperation: async (input) => {
      const retryBackoffBaseMs = normalizeProjectionOperationBackoffMs(
        input.retryBackoffBaseMs,
        DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_BASE_MS,
      );
      const retryBackoffMaxMs = Math.max(
        retryBackoffBaseMs,
        normalizeProjectionOperationBackoffMs(
          input.retryBackoffMaxMs,
          DEFAULT_PROJECTION_OPERATION_RETRY_BACKOFF_MAX_MS,
        ),
      );
      return runControlPlaneWrite(db, async (queryable) => {
        // A retryable failure requeues the operation behind an exponential
        // backoff (attempt_count was already charged at claim time), releasing
        // the claim so younger operations proceed past it in the meantime. A
        // requested cancel wins over the requeue.
        const result = await queryable.query<ProjectionOperationRow>(
          `UPDATE platform_projection_operations AS operation
         SET state = CASE
               WHEN $4 = 'queued' AND operation.state = 'cancel_requested' THEN 'cancelled'
               ELSE $4
             END,
             error = $5::jsonb,
             claim_owner_id = CASE WHEN $4 = 'queued' THEN NULL ELSE operation.claim_owner_id END,
             claimed_until = NULL,
             attempt_count = CASE
               WHEN $8::boolean THEN GREATEST(operation.attempt_count - 1, 0)
               ELSE operation.attempt_count
             END,
             next_eligible_at = CASE
               WHEN $8::boolean THEN now()
               WHEN $4 = 'queued' THEN
                 now()
                 + (
                   LEAST(
                     $7::numeric,
                     $6::numeric * power(2::numeric, LEAST(GREATEST(operation.attempt_count - 1, 0), 10))
                   )::integer::text || ' milliseconds'
                 )::interval
               ELSE operation.next_eligible_at
             END,
             completed_at = CASE
               WHEN $4 = 'failed' OR operation.state = 'cancel_requested' THEN now()
               ELSE operation.completed_at
             END,
             updated_at = now()
         WHERE operation_id = $1
           AND claim_owner_id = $2
           AND claim_fencing_token = $3::bigint
           AND state IN ('running', 'cancel_requested')
           AND claimed_until > now()
         RETURNING ${PROJECTION_OPERATION_COLUMNS}`,
          [
            input.operationId,
            input.ownerId,
            input.fencingToken,
            input.retryable ? "queued" : "failed",
            JSON.stringify(input.error),
            retryBackoffBaseMs,
            retryBackoffMaxMs,
            Boolean(input.retryable && input.refundAttempt),
          ],
        );
        if (!result.rows[0]) {
          return false;
        }

        await appendProjectionOperationEvent(queryable, mapProjectionOperationRow(result.rows[0]));
        return true;
      });
    },
    cancelProjectionOperation: async (input) => {
      return runControlPlaneWrite(db, async (queryable) => {
        const result = await queryable.query<ProjectionOperationRow>(
          `UPDATE platform_projection_operations
         SET state = CASE
               WHEN state = 'queued' THEN 'cancelled'
               WHEN state = 'running' THEN 'cancel_requested'
               ELSE state
             END,
             error = CASE
               WHEN state = 'queued' THEN $2::jsonb
               ELSE error
             END,
             completed_at = CASE
               WHEN state = 'queued' THEN now()
               ELSE completed_at
             END,
             updated_at = now()
         WHERE operation_id = $1
           AND state IN ('queued', 'running')
         RETURNING ${PROJECTION_OPERATION_COLUMNS}`,
          [
            input.operationId,
            JSON.stringify({
              code: "cancel_requested",
              requestedByUserId: input.requestedByUserId ?? null,
            }),
          ],
        );
        if (!result.rows[0]) {
          return false;
        }

        await appendProjectionOperationEvent(queryable, mapProjectionOperationRow(result.rows[0]));
        return true;
      });
    },
    getProjectionOperation: async (operationId) => {
      const result = await db.query<ProjectionOperationRow>(
        `SELECT ${PROJECTION_OPERATION_COLUMNS}
         FROM platform_projection_operations
         WHERE operation_id = $1`,
        [operationId],
      );

      return result.rows[0] ? mapProjectionOperationRow(result.rows[0]) : null;
    },
    listProjectionOperationEvents: async (operationId, afterSequence = 0) =>
      listProjectionOperationEvents(db, operationId, afterSequence),
    waitForProjectionOperationEvents: (input) => projectionOperationWaiter.wait(input),
    listProjectionOperations: async (input = {}) => {
      const { predicates, params } = buildProjectionOperationPredicates(input);

      const limit = Math.max(1, Math.min(input.limit ?? DEFAULT_PROJECTION_OPERATION_LIMIT, 200));
      params.push(limit);

      const whereSql = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
      const result = await db.query<ProjectionOperationRow>(
        `SELECT ${PROJECTION_OPERATION_COLUMNS}
         FROM platform_projection_operations
         ${whereSql}
         ORDER BY requested_at DESC
         LIMIT $${params.length}`,
        params,
      );

      return result.rows.map(mapProjectionOperationRow);
    },
    summarizeProjectionOperations: async (input = {}) => {
      const { predicates, params } = buildProjectionOperationPredicates(input);
      const whereSql = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
      const result = await db.query<
        Readonly<{
          queued_count: string | number | bigint;
          running_count: string | number | bigint;
          failed_count: string | number | bigint;
          cancel_requested_count: string | number | bigint;
          oldest_queued_at: Date | string | null;
          oldest_running_at: Date | string | null;
          average_duration_ms: string | number | null;
        }>
      >(
        `SELECT
           COUNT(*) FILTER (WHERE state = 'queued') AS queued_count,
           COUNT(*) FILTER (WHERE state = 'running') AS running_count,
           COUNT(*) FILTER (WHERE state = 'failed') AS failed_count,
           COUNT(*) FILTER (WHERE state = 'cancel_requested') AS cancel_requested_count,
           MIN(requested_at) FILTER (WHERE state = 'queued') AS oldest_queued_at,
           MIN(started_at) FILTER (WHERE state IN ('running', 'cancel_requested')) AS oldest_running_at,
           AVG(EXTRACT(EPOCH FROM (COALESCE(completed_at, now()) - started_at)) * 1000)
             FILTER (WHERE started_at IS NOT NULL) AS average_duration_ms
         FROM platform_projection_operations
         ${whereSql}`,
        params,
      );
      const row = result.rows[0];

      return {
        queuedCount: String(row?.queued_count ?? "0"),
        runningCount: String(row?.running_count ?? "0"),
        failedCount: String(row?.failed_count ?? "0"),
        cancelRequestedCount: String(row?.cancel_requested_count ?? "0"),
        oldestQueuedAt: formatNullableTimestamp(row?.oldest_queued_at ?? null),
        oldestRunningAt: formatNullableTimestamp(row?.oldest_running_at ?? null),
        averageDurationMs:
          row?.average_duration_ms == null ? null : String(Math.round(Number(row.average_duration_ms))),
      };
    },
    claimScheduledRunner: async (input) => {
      const intervalMs = Math.max(1, Math.floor(input.intervalMs));
      await db.query(
        `INSERT INTO platform_scheduled_runners (
           runner_name,
           interval_ms,
           next_run_at,
           updated_at
         ) VALUES ($1, $2, now(), now())
         ON CONFLICT (runner_name) DO NOTHING`,
        [input.runnerName, intervalMs],
      );

      const result = await db.query(
        `UPDATE platform_scheduled_runners
         SET
           interval_ms = $2::integer,
           last_started_at = now(),
           next_run_at = now() + ($2::integer::text || ' milliseconds')::interval,
           updated_at = now()
         WHERE runner_name = $1
           AND next_run_at <= now()`,
        [input.runnerName, intervalMs],
      );

      return (result.rowCount ?? 0) > 0;
    },
    recordScheduledRunnerCompleted: async (input) => {
      await db.query(
        `UPDATE platform_scheduled_runners
         SET
           last_completed_at = now(),
           updated_at = now()
         WHERE runner_name = $1`,
        [input.runnerName],
      );
    },
    getProjectionWakeRelayCursor: async (sourceContextName) => {
      const result = await db.query<ProjectionWakeRelayCursorRow>(
        `SELECT source_context_name,
                last_fanout_position,
                last_required_cursor,
                owner_id,
                fencing_token,
                metadata,
                updated_at
         FROM platform_projection_wake_relay_cursors
         WHERE source_context_name = $1`,
        [sourceContextName],
      );

      return result.rows[0] ? mapProjectionWakeRelayCursorRow(result.rows[0]) : null;
    },
    listProjectionWakeRelayCursors: async () => {
      const result = await db.query<ProjectionWakeRelayCursorRow>(
        `SELECT source_context_name,
                last_fanout_position,
                last_required_cursor,
                owner_id,
                fencing_token,
                metadata,
                updated_at
         FROM platform_projection_wake_relay_cursors
         ORDER BY source_context_name`,
      );

      return result.rows.map(mapProjectionWakeRelayCursorRow);
    },
    advanceProjectionWakeRelayCursor: async (input) => {
      const result = await db.query<ProjectionWakeRelayCursorRow>(
        `WITH active_lease AS (
           SELECT 1
           FROM platform_control_leases
           WHERE lease_name = $4
             AND owner_id = $5
             AND fencing_token = $6::bigint
             AND expires_at > now()
         ),
         existing AS (
           SELECT source_context_name,
                  last_fanout_position,
                  last_required_cursor,
                  owner_id,
                  fencing_token,
                  metadata,
                  updated_at
           FROM platform_projection_wake_relay_cursors
           WHERE source_context_name = $1
         ),
         inserted AS (
           INSERT INTO platform_projection_wake_relay_cursors (
             source_context_name,
             last_fanout_position,
             last_required_cursor,
             owner_id,
             fencing_token,
             metadata,
             updated_at
           )
           SELECT $1, $2::bigint, $3, $5, $6::bigint, $7::jsonb, now()
           WHERE EXISTS (SELECT 1 FROM active_lease)
             AND NOT EXISTS (SELECT 1 FROM existing)
           ON CONFLICT (source_context_name) DO NOTHING
           RETURNING source_context_name,
                     last_fanout_position,
                     last_required_cursor,
                     owner_id,
                     fencing_token,
                     metadata,
                     updated_at
         ),
         updated AS (
           UPDATE platform_projection_wake_relay_cursors cursor
           SET last_fanout_position = $2::bigint,
               last_required_cursor = $3,
               owner_id = $5,
               fencing_token = $6::bigint,
               metadata = cursor.metadata || $7::jsonb,
               updated_at = now()
           WHERE cursor.source_context_name = $1
             AND cursor.last_fanout_position < $2::bigint
             AND EXISTS (SELECT 1 FROM active_lease)
           RETURNING cursor.source_context_name,
                     cursor.last_fanout_position,
                     cursor.last_required_cursor,
                     cursor.owner_id,
                     cursor.fencing_token,
                     cursor.metadata,
                     cursor.updated_at
         )
         SELECT * FROM inserted
         UNION ALL
         SELECT * FROM updated
         UNION ALL
         SELECT existing.*
         FROM existing
         WHERE existing.last_fanout_position >= $2::bigint
           AND EXISTS (SELECT 1 FROM active_lease)
         LIMIT 1`,
        [
          input.sourceContextName,
          input.lastFanOutPosition.toString(),
          input.lastRequiredCursor ?? null,
          input.lease.leaseName,
          input.lease.ownerId,
          input.lease.fencingToken,
          JSON.stringify(input.metadata ?? {}),
        ],
      );

      return result.rows[0] ? mapProjectionWakeRelayCursorRow(result.rows[0]) : null;
    },
  };
}

function buildProjectionOperationPredicates(input: Omit<ProjectionOperationListFilter, "limit">) {
  const predicates: string[] = [];
  const params: unknown[] = [];

  if (input.contextName) {
    params.push(input.contextName);
    predicates.push(`context_name = $${params.length}`);
  }
  if (input.projectionName) {
    params.push(input.projectionName);
    predicates.push(`projection_name = $${params.length}`);
  }
  if (input.state) {
    params.push(input.state);
    predicates.push(`state = $${params.length}`);
  }
  if (input.requestedByUserId) {
    params.push(input.requestedByUserId);
    predicates.push(`requested_by_user_id = $${params.length}`);
  }

  return { predicates, params };
}

const PROJECTION_OPERATION_COLUMN_NAMES = [
  "operation_id",
  "operation_kind",
  "state",
  "context_name",
  "projection_name",
  "projection_key",
  "stream_id",
  "requested_by_user_id",
  "requested_by_account_id",
  "claim_owner_id",
  "claim_fencing_token",
  "claimed_until",
  "attempt_count",
  "next_eligible_at",
  "progress",
  "result",
  "error",
  "requested_at",
  "started_at",
  "updated_at",
  "completed_at",
] as const;

const PROJECTION_OPERATION_COLUMNS = projectionOperationColumns();

function projectionOperationColumns(alias?: string): string {
  return PROJECTION_OPERATION_COLUMN_NAMES.map((columnName) => (alias ? `${alias}.${columnName}` : columnName)).join(
    ",\n  ",
  );
}

/** One request at a time for the same work. The platform API's native host takes the same lock. */
const PROJECTION_OPERATION_TARGET_LOCK_SQL =
  "SELECT pg_advisory_xact_lock(hashtextextended('projection-operation:' || $1::text, 0))";

/** What was already asked for and has not ended. Asked for again, it is answered instead of done twice. */
const PENDING_PROJECTION_OPERATION_SQL = `SELECT ${PROJECTION_OPERATION_COLUMNS}
  FROM platform_projection_operations
  WHERE state IN ('queued', 'running')
    AND operation_kind = $1
    AND context_name = $2
    AND projection_name IS NOT DISTINCT FROM $3::text
    AND projection_key IS NOT DISTINCT FROM $4::text
    AND stream_id IS NOT DISTINCT FROM $5::text
  ORDER BY requested_at, operation_id
  LIMIT 1`;

function createProjectionOperationId(): string {
  return createInternalId("projection-operation");
}

function mapProjectionWakeRelayCursorRow(row: ProjectionWakeRelayCursorRow): ProjectionWakeRelayCursorRecord {
  return {
    sourceContextName: row.source_context_name,
    lastFanOutPosition: BigInt(row.last_fanout_position),
    lastRequiredCursor: row.last_required_cursor,
    ownerId: row.owner_id,
    fencingToken: String(row.fencing_token),
    metadata: readJsonRecord(row.metadata) ?? {},
    updatedAt: formatTimestamp(row.updated_at),
  };
}

function mapProjectionOperationRow(row: ProjectionOperationRow | undefined): ProjectionOperationRecord {
  if (!row) {
    throw new Error("Projection operation query did not return a row.");
  }

  return {
    operationId: row.operation_id,
    operationKind: row.operation_kind,
    state: row.state,
    contextName: row.context_name,
    projectionName: row.projection_name,
    projectionKey: row.projection_key,
    streamId: row.stream_id,
    requestedByUserId: row.requested_by_user_id,
    requestedByAccountId: row.requested_by_account_id,
    claimOwnerId: row.claim_owner_id,
    claimFencingToken: row.claim_fencing_token === null ? null : String(row.claim_fencing_token),
    claimedUntil: formatNullableTimestamp(row.claimed_until),
    attemptCount: Number(row.attempt_count ?? 0),
    nextEligibleAt: formatTimestamp(row.next_eligible_at ?? new Date(0)),
    progress: readJsonRecord(row.progress) ?? {},
    result: readJsonRecord(row.result),
    error: readJsonRecord(row.error),
    requestedAt: formatTimestamp(row.requested_at),
    startedAt: formatNullableTimestamp(row.started_at),
    updatedAt: formatTimestamp(row.updated_at),
    completedAt: formatNullableTimestamp(row.completed_at),
  };
}

async function appendProjectionOperationEvent(db: PgQueryable, operation: ProjectionOperationRecord): Promise<void> {
  const sequenceResult = await db.query<{ event_sequence: number | string }>(
    `UPDATE platform_projection_operations
     SET event_sequence = event_sequence + 1
     WHERE operation_id = $1
     RETURNING event_sequence`,
    [operation.operationId],
  );
  const sequence = Number(sequenceResult.rows[0]?.event_sequence ?? 0);
  if (!sequence) {
    throw new Error("Projection operation event sequence was not reserved.");
  }

  await db.query(
    `INSERT INTO platform_projection_operation_events (
       operation_id,
       sequence,
       event_name,
       snapshot,
       created_at
     ) VALUES ($1, $2, 'status', $3::jsonb, now())`,
    [operation.operationId, sequence, JSON.stringify(operation)],
  );
  await emitPostgresWorkSignalNotification(db, {
    channel: PROJECTION_OPERATION_NOTIFY_CHANNEL,
    envelope: {
      kind: PROJECTION_OPERATION_WORK_SIGNAL_KIND,
      source: "platform-control-plane",
      payload: { operationId: operation.operationId, sequence },
    },
  });
}

async function listProjectionOperationEvents(
  db: PgQueryable,
  operationId: string,
  afterSequence = 0,
): Promise<readonly ProjectionOperationEvent[]> {
  const result = await db.query<ProjectionOperationEventRow>(
    `SELECT sequence, event_name, snapshot, created_at
     FROM platform_projection_operation_events
     WHERE operation_id = $1
       AND sequence > $2
     ORDER BY sequence ASC
     LIMIT 100`,
    [operationId, Math.max(0, Math.floor(afterSequence))],
  );

  return result.rows.map((row) => ({
    sequence: Number(row.sequence),
    eventName: row.event_name,
    operation: readProjectionOperationSnapshot(row.snapshot),
    createdAt: formatTimestamp(row.created_at),
  }));
}

function readProjectionOperationSnapshot(value: unknown): ProjectionOperationRecord {
  if (typeof value === "string") {
    return JSON.parse(value) as ProjectionOperationRecord;
  }

  return value as ProjectionOperationRecord;
}

function formatTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function formatNullableTimestamp(value: Date | string | null): string | null {
  return value === null ? null : formatTimestamp(value);
}

function readJsonRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  if (typeof value === "string" && value.length > 0) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  return null;
}

function readJsonRecordArray(value: unknown): readonly Record<string, unknown>[] {
  if (typeof value === "string" && value.length > 0) {
    try {
      return readJsonRecordArray(JSON.parse(value));
    } catch {
      return [];
    }
  }

  return Array.isArray(value)
    ? value.flatMap((entry) => {
        const record = readJsonRecord(entry);
        return record ? [record] : [];
      })
    : [];
}

async function runControlPlaneWrite<T>(db: PgTransactionalPool, work: (queryable: PgQueryable) => Promise<T>) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    assertPgCommitted(await client.query("COMMIT"));
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function createProjectionOperationNotificationWaiter(db: PgTransactionalPool) {
  // On a transaction-pooled pool the composite waiter never issues LISTEN; waits poll.
  const waiter = createPostgresWorkSignalWaiter(db, {
    channel: PROJECTION_OPERATION_NOTIFY_CHANNEL,
    // Circuit-break LISTEN redials under sustained control-DB connect
    // failures; waits fall back to their bounded polling either way.
    listenRetryCooldownMs: 60_000,
  });

  return {
    wait: async (input: Readonly<{ operationId: string; signal?: AbortSignal; timeoutMs?: number }>) => {
      await waiter.wait({
        timeoutMs: input.timeoutMs,
        signal: input.signal,
        matches: (notification) => projectionOperationNotificationMatches(notification, input.operationId),
      });
    },
    stop: () => waiter.stop(),
  };
}

function projectionOperationNotificationMatches(
  notification: PostgresWorkSignalNotification,
  operationId: string,
): boolean {
  if (
    notification.envelope?.kind === PROJECTION_OPERATION_WORK_SIGNAL_KIND &&
    notification.envelope.payload.operationId === operationId
  ) {
    return true;
  }

  const payload = notification.payload;
  if (!payload) {
    return false;
  }

  try {
    const parsed = JSON.parse(payload) as { operationId?: unknown };
    return parsed.operationId === operationId;
  } catch {
    return false;
  }
}
