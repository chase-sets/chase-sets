import type { BcApiModule, BcSchemaMigration, BcSchemaMigrationClient } from "@chase-sets/bounded-context-module";
import {
  assertPgCommitted,
  eventCorePostgresSchemaSql,
  eventStoreEventsReadIndexStatements,
  createPostgresEventStore,
  type PgPoolClient,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";

const DATABASE_RETRY_DELAY_MS = 1_000;
const DATABASE_MAX_RETRIES = 30;
const SCHEMA_BOOTSTRAP_LOCK_INITIAL_RETRY_DELAY_MS = 500;
const SCHEMA_BOOTSTRAP_LOCK_MAX_RETRY_DELAY_MS = 5_000;
export const SCHEMA_BOOTSTRAP_LOCK_WAIT_TIMEOUT_MS = 600_000;
export const SCHEMA_BOOTSTRAP_LOCK_QUERY_TIMEOUT_MS = 15_000;
export const SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_SETTING = "5s";
export const SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRIES = 8;
export const SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_BUDGET_MS = 600_000;
export const SCHEMA_BOOTSTRAP_ADVISORY_LOCK_NAMESPACE = "chase_sets_schema_bootstrap";
const SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_BASE_DELAY_MS = 1_000;
const SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_MAX_DELAY_MS = 15_000;
const SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_JITTER_MS = 500;
const PROJECTION_STATUS_REFRESH_CONCURRENCY = 4;
const SUBSCRIPTION_APPLICATION_LEDGER_RETAIN_APPLIED_EVENTS = 10_000n;
export const SUBSCRIPTION_CHECKPOINTS_TABLE = "event_subscription_checkpoints";
const PROJECTION_RECOVERY_MARKERS_TABLE = "event_projection_recovery_markers";
export const PROJECTION_GROUP_REVISIONS_TABLE = "event_projection_group_revisions";
export const PROJECTION_GROUP_GENERATIONS_TABLE = "event_projection_group_generations";
export const SCHEMA_MIGRATIONS_TABLE = "bounded_context_schema_migrations";
export const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const CONCURRENTLY_KEYWORD_RE = /\bconcurrently\b/i;
const CONCURRENT_INDEX_CREATE_RE =
  /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")+"|[A-Za-z_][\w$]*)/i;
/**
 * A crash or a failover empties every unlogged table, and filling them again from the events takes hours. Migrations and
 * some boot SQL still make tables unlogged, so this comes after all of them. The native bootstrap has the same text.
 *
 * Each table is a transaction of its own. PostgreSQL logs a table only after the tables it refers to. The recovery markers
 * stay unlogged until no other table is: a crash in between then still empties them, which is how a projection group
 * notices that it lost rows.
 *
 * Whoever wants to read a table waits behind a lock that is still asked for. So it is asked for at most 2 s at a time,
 * and readers have twice as long to themselves before the next try. After five tries the table is left for next time.
 *
 * The caller's statement_timeout ends the table in work, and a full disk does too. PostgreSQL counts that time once for
 * the whole block, so nothing may follow. The first table had all the time there is, unless it waited for a lock. When
 * even that was too short, its comment says so, and no later bootstrap tries it again. Only the message tells the end of
 * the time from a cancel by hand, because both have the same code. A server with messages in another language gives no
 * table up.
 */
const LOG_TABLES_SQL = `DO $$
DECLARE
  next_table oid;
  is_first boolean := true;
  passed_over oid[] := '{}';
  misses integer := 0;
  patience_ms integer := least(
    nullif((SELECT setting::integer FROM pg_settings WHERE name = 'lock_timeout'), 0),
    2000
  );
BEGIN
  LOOP
    SELECT relation.oid INTO next_table
    FROM pg_class AS relation
    WHERE relation.relnamespace = current_schema()::regnamespace
      AND relation.relkind = 'r'
      AND relation.relpersistence = 'u'
      AND relation.oid <> ALL (passed_over)
      AND obj_description(relation.oid, 'pg_class') IS DISTINCT FROM 'A schema bootstrap could not log this table in time.'
      AND NOT EXISTS (
        SELECT FROM pg_constraint AS reference
        JOIN pg_class AS referred ON referred.oid = reference.confrelid
        WHERE reference.contype = 'f'
          AND reference.conrelid = relation.oid
          AND reference.confrelid <> relation.oid
          AND referred.relpersistence = 'u'
      )
      AND (
        relation.relname <> 'event_projection_recovery_markers'
        OR NOT EXISTS (
          SELECT FROM pg_class AS other
          WHERE other.relnamespace = relation.relnamespace
            AND other.relkind = 'r'
            AND other.relpersistence = 'u'
            AND other.oid <> relation.oid
        )
      )
    ORDER BY (
      SELECT sum(part.relpages)
      FROM pg_class AS part
      WHERE part.oid IN (relation.oid, relation.reltoastrelid)
        OR part.oid IN (SELECT index_row.indexrelid FROM pg_index AS index_row WHERE index_row.indrelid = relation.oid)
    ), relation.relname
    LIMIT 1;
    EXIT WHEN next_table IS NULL;
    PERFORM set_config('lock_timeout', patience_ms::text, true);
    BEGIN
      IF misses > 0 THEN
        PERFORM pg_sleep(patience_ms * 2 / 1000.0);
      END IF;
      EXECUTE format('ALTER TABLE %s SET LOGGED', next_table::regclass);
      is_first := false;
      misses := 0;
    EXCEPTION
      WHEN lock_not_available OR deadlock_detected THEN
        misses := misses + 1;
        IF misses = 5 THEN
          passed_over := passed_over || next_table;
          is_first := false;
          misses := 0;
        END IF;
      WHEN query_canceled OR disk_full THEN
        IF is_first AND misses = 0 AND SQLERRM = 'canceling statement due to statement timeout' THEN
          BEGIN
            EXECUTE format(
              'COMMENT ON TABLE %s IS %L',
              next_table::regclass,
              'A schema bootstrap could not log this table in time.'
            );
          EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
            NULL;
          END;
        END IF;
        EXIT;
    END;
    COMMIT;
  END LOOP;
END $$;`;
const UNLOGGED_TABLES_SQL = `SELECT relation.relname AS name,
  obj_description(relation.oid, 'pg_class') IS NOT DISTINCT FROM 'A schema bootstrap could not log this table in time.'
    AS is_given_up
FROM pg_class AS relation
WHERE relation.relnamespace = current_schema()::regnamespace
  AND relation.relkind = 'r'
  AND relation.relpersistence = 'u'
ORDER BY relation.relname`;
const INVALID_INDEXES_SQL = `SELECT index_class.relname AS name,
       EXISTS (
         SELECT 1 FROM pg_stat_progress_create_index AS build
         WHERE build.datname = current_database()
           AND (build.relid = index_row.indrelid OR build.relid IS NULL)
       ) AS building
FROM pg_index AS index_row
JOIN pg_class AS index_class ON index_class.oid = index_row.indexrelid
WHERE NOT index_row.indisvalid
  AND index_class.relkind = 'i'
  AND index_class.relnamespace = current_schema()::regnamespace
ORDER BY index_class.relname`;
// Another role's session hides its age and statement, so it is listed without them. The log can be public, so a
// statement ends at its first quoted value.
const LOCK_HOLDERS_SQL = `SELECT activity.pid, activity.usename AS role, activity.state,
       activity.wait_event_type || ':' || activity.wait_event AS "waitingFor",
       round(extract(epoch FROM now() - activity.xact_start))::integer AS "openForSeconds",
       array_agg(DISTINCT lock.relation::regclass::text || ' ' || lock.mode) AS locks,
       left(regexp_replace(regexp_replace(activity.query, '(''|\\$[^0-9]).*', '...'), '\\s+', ' ', 'g'), 200) AS statement
FROM pg_locks AS lock
JOIN pg_stat_activity AS activity ON activity.pid = lock.pid
JOIN pg_class AS relation ON relation.oid = lock.relation
WHERE lock.granted
  AND lock.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND relation.relkind IN ('r', 'p')
  AND relation.relnamespace = current_schema()::regnamespace
  AND lock.pid <> pg_backend_pid()
GROUP BY activity.pid, activity.usename, activity.state, activity.wait_event_type, activity.wait_event,
         activity.xact_start, activity.query
ORDER BY activity.xact_start NULLS LAST
LIMIT 5`;
const DISCARD_SCHEMA_BOOTSTRAP_CLIENT = true;
// PostgreSQL finishes a statement whose bootstrap was killed, and its session keeps this lock until then. Its key is
// not the bootstrap's own, because one of these databases also holds that one. native-schema-bootstrap takes it too.
const WAIT_FOR_UNFINISHED_WORK_SQL =
  "SELECT pg_advisory_lock(hashtextextended('chase_sets_schema_bootstrap_work:' || current_database(), 0))";

export type SchemaBootstrapOptions = Readonly<{
  advisoryLockMode?: "acquire" | "held-by-caller";
  lockAcquisitionTimeoutMs?: number;
  lockQueryTimeoutMs?: number;
  lockTimeoutMs?: number;
  lockTimeoutRetryBudgetMs?: number;
  lockTimeoutRetryBaseDelayMs?: number;
  lockTimeoutRetryMaxDelayMs?: number;
  lockTimeoutRetryJitterMs?: number;
  /**
   * When to begin with no further database's unlogged tables, and when to end the work on them, as `Date.now()` tells it.
   * With "all" there is no end. "count", which it does unless told otherwise, only tells which tables are unlogged, and
   * null does not even look.
   */
  logTables?: Readonly<{ beginUntil: number; endAt: number }> | "all" | "count" | null;
}>;

export type SchemaBootstrapLockAcquisition = Readonly<{
  attempts: number;
  waited: boolean;
}>;

// These no-op on a current table but still lock it until the whole boot query ends, so they run once from the ledger.
const eventStoreTableUpgradeSql =
  eventCorePostgresSchemaSql
    .split("-- event-store-table-upgrade:start")[1]
    ?.split("-- event-store-table-upgrade:end")[0]
    ?.trim() ?? "";

const eventStoreTableUpgradeMigration = {
  migrationId: "20261228_event_store_table_upgrades",
  description: "Add event-store and subscription columns that databases from earlier releases may lack.",
  statements: [
    eventStoreTableUpgradeSql,
    `ALTER TABLE ${SUBSCRIPTION_CHECKPOINTS_TABLE}
  ADD COLUMN IF NOT EXISTS lease_owner_id text NULL,
  ADD COLUMN IF NOT EXISTS lease_fencing_token bigint NULL;`,
    `ALTER TABLE ${PROJECTION_GROUP_GENERATIONS_TABLE}
  ADD COLUMN IF NOT EXISTS target_projection_revision integer NULL CHECK (target_projection_revision IS NULL OR target_projection_revision >= 1),
  ADD COLUMN IF NOT EXISTS previous_generation bigint NULL CHECK (previous_generation IS NULL OR previous_generation >= 1),
  ADD COLUMN IF NOT EXISTS previous_generation_retain_until timestamptz NULL;`,
    `ALTER TABLE event_subscription_applications
  ADD COLUMN IF NOT EXISTS lease_owner_id text NULL,
  ADD COLUMN IF NOT EXISTS lease_fencing_token bigint NULL;`,
  ],
};

const eventStoreEventsBackfillSql = `UPDATE event_store_events
SET stream_context_name = split_part(stream_id, '.', 1),
    stream_category = regexp_replace(stream_id, '-[^-]*$', '')
WHERE stream_context_name IS NULL
   OR stream_category IS NULL;`;

const eventStoreEventsContextNotNullSql = `ALTER TABLE event_store_events
  ALTER COLUMN stream_context_name SET NOT NULL,
  ALTER COLUMN stream_category SET NOT NULL;`;

const contextBackfillMigration = {
  migrationId: "20260628_event_store_context_columns_backfill",
  description: "Backfill event-store context/category columns and enforce NOT NULL.",
  statements: [eventStoreEventsBackfillSql, eventStoreEventsContextNotNullSql],
};

const concurrentEventStoreIndexesMigration = {
  migrationId: "20260628_event_store_events_concurrent_indexes",
  description: "Create event-store event indexes concurrently outside boot-time schema SQL.",
  statements: eventStoreEventsReadIndexStatements.map((statement) => statement.concurrent),
};

// The unique constraint on (stream_id, stream_version), the primary key and the (event_type, global_position) index
// serve the same reads.
const redundantEventStoreIndexesMigration = {
  migrationId: "20261228_event_store_redundant_indexes",
  description: "Drop event indexes that repeat another event index.",
  statements: [
    "DROP INDEX CONCURRENTLY IF EXISTS event_store_events_stream_idx;",
    "DROP INDEX CONCURRENTLY IF EXISTS event_store_events_global_idx;",
    "DROP INDEX CONCURRENTLY IF EXISTS event_store_events_type_idx;",
  ],
};

// Projections read by event type or stream prefix in position order, which the two remaining indexes and the primary
// key serve. Every append also had to write these four.
const unneededEventStoreIndexesMigration = {
  migrationId: "20270101_event_store_unneeded_indexes",
  description: "Drop event indexes by tenant and by category, which no read needs.",
  statements: [
    "DROP INDEX CONCURRENTLY IF EXISTS event_store_events_tenant_global_idx;",
    "DROP INDEX CONCURRENTLY IF EXISTS event_store_events_tenant_type_global_idx;",
    "DROP INDEX CONCURRENTLY IF EXISTS event_store_events_context_category_type_global_idx;",
    "DROP INDEX CONCURRENTLY IF EXISTS event_store_events_context_category_global_idx;",
  ],
};

const eventStoreWriteHotFillfactorLockTimeoutSql = `SET lock_timeout = '5s';`;

const eventStoreStreamsFillfactorSql = `ALTER TABLE event_store_streams
  SET (fillfactor = 90);`;

const eventProjectionCheckpointsFillfactorSql = `ALTER TABLE event_projection_checkpoints
  SET (fillfactor = 90);`;

const eventStoreWriteHotFillfactorMigration = {
  migrationId: "20260710_event_store_write_hot_fillfactor",
  description: "Set fillfactor 90 on write-hot event-store stream and projection checkpoint tables.",
  statements: [
    eventStoreWriteHotFillfactorLockTimeoutSql,
    eventStoreStreamsFillfactorSql,
    eventProjectionCheckpointsFillfactorSql,
  ],
};

const projectionRecoveryMarkerBackfillMigration = {
  migrationId: "20260710_projection_recovery_marker_backfill",
  description: "Seed unlogged recovery markers from durable projector and subscription checkpoints.",
  statements: [
    `INSERT INTO ${PROJECTION_RECOVERY_MARKERS_TABLE} (
       projection_kind,
       projection_key,
       last_global_position,
       updated_at
     )
     SELECT 'projector', projector_name, last_global_position, updated_at
     FROM event_projection_checkpoints
     ON CONFLICT (projection_kind, projection_key) DO UPDATE SET
       last_global_position = EXCLUDED.last_global_position,
       updated_at = EXCLUDED.updated_at`,
    `INSERT INTO ${PROJECTION_RECOVERY_MARKERS_TABLE} (
       projection_kind,
       projection_key,
       last_global_position,
       updated_at
     )
     SELECT 'subscription', checkpoint_key, last_global_position, updated_at
     FROM ${SUBSCRIPTION_CHECKPOINTS_TABLE}
     ON CONFLICT (projection_kind, projection_key) DO UPDATE SET
       last_global_position = EXCLUDED.last_global_position,
       updated_at = EXCLUDED.updated_at`,
  ],
};

const configurationEpochMigration = {
  migrationId: "20261022_configuration_epoch_closure",
  description: "Create acknowledged configuration epoch guard, topology and CLOSED-THROUGH receipt tables.",
  statements: [
    eventCorePostgresSchemaSql
      .split("-- configuration-epoch-schema:start")[1]
      ?.split("-- configuration-epoch-schema:end")[0] ?? "",
  ],
};

const ownerStreamReservationMigration = {
  migrationId: "20261028_owner_stream_reservations",
  description: "Create owner-stream reservation, invalidation, request-terminal and inbound-evidence tables.",
  statements: [
    eventCorePostgresSchemaSql
      .split("-- owner-stream-reservation-schema:start")[1]
      ?.split("-- owner-stream-reservation-schema:end")[0] ?? "",
  ],
};

// A server otherwise runs a statement to its end, with its locks, after the process that sent it is gone. The setting
// is per database, so contexts that share a role in development never update the same row at once.
const endAbandonedStatementsMigration = {
  migrationId: "20261230_end_abandoned_statements",
  description: "End a statement within seconds once the client that sent it has disconnected.",
  statements: [
    `DO $$ BEGIN
  EXECUTE format('ALTER ROLE CURRENT_USER IN DATABASE %I SET client_connection_check_interval = ''5s''', current_database());
EXCEPTION
  -- A server that cannot detect a closed connection, or that keeps role settings to itself, works as before.
  WHEN invalid_parameter_value OR insufficient_privilege THEN RAISE WARNING '%', SQLERRM;
END $$;`,
  ],
};

/** What every context's database gets before its own migrations. */
export const contextSchemaMigrations: readonly BcSchemaMigration[] = [
  eventStoreTableUpgradeMigration,
  contextBackfillMigration,
  concurrentEventStoreIndexesMigration,
  redundantEventStoreIndexesMigration,
  unneededEventStoreIndexesMigration,
  eventStoreWriteHotFillfactorMigration,
  projectionRecoveryMarkerBackfillMigration,
  configurationEpochMigration,
  ownerStreamReservationMigration,
  endAbandonedStatementsMigration,
  {
    migrationId: "20261015_subscription_reaction_output_positions",
    description: "Record reaction output positions atomically with completed applications.",
    statements: [
      "ALTER TABLE event_subscription_applications ADD COLUMN IF NOT EXISTS output_global_positions bigint[] NULL;",
    ],
  },
];
const eventCoreBootstrapSchemaSql = removeEventCoreMigrationStatements(eventCorePostgresSchemaSql.trim());

export const eventSubscriptionSchemaSql = `CREATE TABLE IF NOT EXISTS ${SUBSCRIPTION_CHECKPOINTS_TABLE} (
  checkpoint_key text PRIMARY KEY,
  projection_name text NOT NULL,
  source_context_name text NOT NULL,
  subscription_version integer NOT NULL CHECK (subscription_version >= 1),
  last_global_position bigint NOT NULL CHECK (last_global_position >= 0),
  lease_owner_id text NULL,
  lease_fencing_token bigint NULL,
  updated_at timestamptz NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS ${SUBSCRIPTION_CHECKPOINTS_TABLE}_projection_source_version_idx
  ON ${SUBSCRIPTION_CHECKPOINTS_TABLE} (projection_name, source_context_name, subscription_version);

CREATE TABLE IF NOT EXISTS ${PROJECTION_GROUP_REVISIONS_TABLE} (
  target_context_name text NOT NULL,
  projection_name text NOT NULL,
  projection_revision integer NOT NULL CHECK (projection_revision >= 1),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (target_context_name, projection_name)
);

CREATE TABLE IF NOT EXISTS ${PROJECTION_GROUP_GENERATIONS_TABLE} (
  target_context_name text NOT NULL,
  projection_name text NOT NULL,
  active_generation bigint NOT NULL DEFAULT 1 CHECK (active_generation >= 1),
  rebuilding_generation bigint NULL CHECK (rebuilding_generation IS NULL OR rebuilding_generation > active_generation),
  target_projection_revision integer NULL CHECK (target_projection_revision IS NULL OR target_projection_revision >= 1),
  previous_generation bigint NULL CHECK (previous_generation IS NULL OR previous_generation >= 1),
  previous_generation_retain_until timestamptz NULL,
  state text NOT NULL CHECK (state IN ('active', 'rebuilding', 'failed')),
  operation_id text NULL,
  started_at timestamptz NULL,
  cutover_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (target_context_name, projection_name)
);

CREATE INDEX IF NOT EXISTS ${PROJECTION_GROUP_GENERATIONS_TABLE}_state_idx
  ON ${PROJECTION_GROUP_GENERATIONS_TABLE} (state, updated_at DESC);

CREATE TABLE IF NOT EXISTS event_subscription_applications (
  projection_key text NOT NULL,
  event_id text NOT NULL,
  stream_id text NOT NULL,
  stream_version bigint NOT NULL CHECK (stream_version > 0),
  global_position bigint NOT NULL CHECK (global_position >= 0),
  event_type text NOT NULL,
  status text NOT NULL CHECK (status IN ('started', 'applied', 'poison', 'transient')),
  error_message text NULL,
  output_global_positions bigint[] NULL,
  lease_owner_id text NULL,
  lease_fencing_token bigint NULL,
  started_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (projection_key, event_id)
);

CREATE INDEX IF NOT EXISTS event_subscription_applications_projection_position_idx
  ON event_subscription_applications (projection_key, global_position);

CREATE INDEX IF NOT EXISTS event_subscription_applications_projection_status_updated_idx
  ON event_subscription_applications (projection_key, status, updated_at);

CREATE INDEX IF NOT EXISTS event_subscription_applications_status_position_idx
  ON event_subscription_applications (status, global_position);

CREATE TABLE IF NOT EXISTS event_projection_cascade_progress (
  projection_key text NOT NULL,
  event_id text NOT NULL,
  cascade_ordinal integer NOT NULL CHECK (cascade_ordinal >= 0),
  cursor_id text NULL,
  completed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (projection_key, event_id, cascade_ordinal)
);

CREATE INDEX IF NOT EXISTS event_projection_cascade_progress_event_idx
  ON event_projection_cascade_progress (projection_key, event_id);`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForDatabase(
  pool: { query: (sql: string) => Promise<unknown> },
  label = "Database",
): Promise<void> {
  for (let attempt = 1; attempt <= DATABASE_MAX_RETRIES; attempt += 1) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (error) {
      if (attempt === DATABASE_MAX_RETRIES) {
        throw new Error(`${label} did not become ready after ${DATABASE_MAX_RETRIES} attempts.`, { cause: error });
      }

      await sleep(DATABASE_RETRY_DELAY_MS);
    }
  }
}

export async function bootstrapContextDatabase(
  module: Pick<BcApiModule, "contextName" | "schemaSql" | "schemaMigrations">,
  pool: PgTransactionalPool,
  options: SchemaBootstrapOptions = {},
): Promise<void> {
  const { logTables = "count" } = options;
  await waitForDatabase(pool, module.contextName);
  const unlogged = await applyContextSchema(
    pool,
    composeModuleSchemaSql(module),
    module.schemaMigrations ?? [],
    options,
  );
  if (unlogged.length > 0) console.warn(unloggedTablesLine(module.contextName, unlogged, logTables !== "count"));
}

export function composeModuleSchemaSql(module: Pick<BcApiModule, "schemaSql">): string {
  const eventCoreSchemaSql = eventCoreBootstrapSchemaSql.trim();
  const rawEventCoreSchemaSql = eventCorePostgresSchemaSql.trim();
  const moduleSchemaSql = module.schemaSql.trim();
  // Wherever a context lists it, or its migration statements would run at every bootstrap again.
  const normalizedModuleSchemaSql = moduleSchemaSql.replace(rawEventCoreSchemaSql, "").trim();

  return [eventCoreSchemaSql, eventSubscriptionSchemaSql.trim(), normalizedModuleSchemaSql]
    .filter((schemaSql) => schemaSql.length > 0)
    .join("\n\n");
}

export function composeSchemaSql(modules: readonly Pick<BcApiModule, "schemaSql">[]): string {
  const eventCoreSchemaSql = eventCoreBootstrapSchemaSql.trim();
  const rawEventCoreSchemaSql = eventCorePostgresSchemaSql.trim();
  let eventCoreIncluded = false;

  const schemaParts = modules
    .map((module) => module.schemaSql.trim())
    .map((schemaSql) => {
      if (!schemaSql.startsWith(rawEventCoreSchemaSql)) {
        return schemaSql;
      }

      if (!eventCoreIncluded) {
        eventCoreIncluded = true;
        return [eventCoreSchemaSql, schemaSql.slice(rawEventCoreSchemaSql.length).trim()]
          .filter((schemaPart) => schemaPart.length > 0)
          .join("\n\n");
      }

      return schemaSql.slice(rawEventCoreSchemaSql.length).trim();
    })
    .filter((schemaSql) => schemaSql.length > 0);

  return schemaParts.join("\n\n");
}

/** Returns the tables that are still unlogged, unless it was told not to look. */
export async function applyContextSchema(
  pool: PgTransactionalPool,
  schemaSql: string,
  moduleSchemaMigrations: readonly BcSchemaMigration[] = [],
  options: SchemaBootstrapOptions = {},
): Promise<readonly UnloggedTable[]> {
  const startedAt = Date.now();
  const deadlineAt =
    startedAt +
    positiveIntegerMsOrDefault(
      options.lockTimeoutRetryBudgetMs,
      SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_BUDGET_MS,
      "lockTimeoutRetryBudgetMs",
    );
  let lastRetryableError: unknown;
  let lastRetryCondition: SchemaBootstrapRetryCondition = { condition: "lock_timeout", code: "none" };
  let attempts = 0;

  while (Date.now() < deadlineAt) {
    attempts += 1;
    try {
      return await applyContextSchemaOnce(pool, schemaSql, moduleSchemaMigrations, options);
    } catch (error) {
      const retryCondition = classifyPostgresSchemaBootstrapRetryableError(error);
      if (!retryCondition) {
        throw error;
      }

      lastRetryableError = error;
      lastRetryCondition = retryCondition;
      const remainingBudgetMs = deadlineAt - Date.now();
      console.log(
        `Schema bootstrap retryable failure: condition=${retryCondition.condition} code=${retryCondition.code} attempt=${attempts} remainingBudgetMs=${Math.max(0, remainingBudgetMs)}.`,
      );
      if (remainingBudgetMs > 0) {
        await sleep(Math.min(schemaBootstrapLockTimeoutRetryDelayMs(attempts, options), remainingBudgetMs));
      }
    }
  }

  const elapsedMs = Date.now() - startedAt;
  throw new Error(
    `Schema bootstrap hit PostgreSQL ${lastRetryCondition.condition} for ${attempts} attempts over ${elapsedMs}ms while applying idempotent schema SQL. Another database session may be holding a relation lock, or an earlier bootstrap's statement may still be running; retry the deploy after the lock clears or inspect active database sessions if this persists.`,
    { cause: lastRetryableError },
  );
}

export async function withSchemaBootstrapLock<T>(
  pool: PgTransactionalPool,
  options: SchemaBootstrapOptions = {},
  action: (acquisition: SchemaBootstrapLockAcquisition) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let operationError: unknown;
  let cleanupError: unknown;
  let lockAcquired = false;
  let result: T | undefined;

  try {
    await releaseAllSchemaBootstrapAdvisoryLocks(client);
    const acquisition = await acquireSchemaBootstrapLock(client, options);
    lockAcquired = true;
    result = await action(acquisition);
  } catch (error) {
    operationError = error;
  } finally {
    if (lockAcquired) {
      await releaseAllSchemaBootstrapAdvisoryLocks(client).catch((error: unknown) => {
        cleanupError ??= error;
      });
    }
    client.release(operationError ?? cleanupError ?? DISCARD_SCHEMA_BOOTSTRAP_CLIENT);
  }

  if (operationError) {
    throw operationError;
  }
  if (cleanupError) {
    throw cleanupError;
  }

  return result as T;
}

function schemaBootstrapLockTimeoutRetryDelayMs(attempt: number, options: SchemaBootstrapOptions): number {
  const baseDelaySettingMs = positiveIntegerMsOrDefault(
    options.lockTimeoutRetryBaseDelayMs,
    SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_BASE_DELAY_MS,
    "lockTimeoutRetryBaseDelayMs",
  );
  const maxDelaySettingMs = positiveIntegerMsOrDefault(
    options.lockTimeoutRetryMaxDelayMs,
    SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_MAX_DELAY_MS,
    "lockTimeoutRetryMaxDelayMs",
  );
  const jitterSettingMs = nonNegativeIntegerMsOrDefault(
    options.lockTimeoutRetryJitterMs,
    SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_RETRY_JITTER_MS,
    "lockTimeoutRetryJitterMs",
  );
  const baseDelayMs = Math.min(maxDelaySettingMs, baseDelaySettingMs * 2 ** Math.max(0, attempt - 1));
  const jitterMs = jitterSettingMs > 0 ? (attempt * 137) % jitterSettingMs : 0;
  return baseDelayMs + jitterMs;
}

async function applyContextSchemaOnce(
  pool: PgTransactionalPool,
  schemaSql: string,
  moduleSchemaMigrations: readonly BcSchemaMigration[],
  options: SchemaBootstrapOptions,
): Promise<readonly UnloggedTable[]> {
  const client = await pool.connect();
  let unlogged: readonly UnloggedTable[] = [];
  let operationError: unknown;
  let cleanupError: unknown;
  let lockAcquired = false;
  let lockTimeoutSet = false;
  const shouldAcquireLock = options.advisoryLockMode !== "held-by-caller";

  try {
    if (shouldAcquireLock) {
      await releaseAllSchemaBootstrapAdvisoryLocks(client);
      await acquireSchemaBootstrapLock(client, options);
      lockAcquired = true;
    }
    await client.query(`SET lock_timeout TO '${schemaBootstrapLockTimeoutSetting(options)}'`);
    lockTimeoutSet = true;
    // The caller has a session of its own, so this one ends with the work and may hold a lock until then.
    if (!shouldAcquireLock) await client.query(WAIT_FOR_UNFINISHED_WORK_SQL);
    await client.query(createSchemaMigrationsTableSql());
    await client.query(schemaSql);
    for (const migration of [...contextSchemaMigrations, ...moduleSchemaMigrations]) {
      await applySchemaMigration(client, migration);
    }
    const { logTables = "count" } = options;
    if (logTables !== null) unlogged = await logProjectionTables(client, logTables);
    await reportInvalidIndexes(client);
  } catch (error) {
    operationError = error;
    if (classifyPostgresSchemaBootstrapRetryableError(error)?.condition === "lock_timeout") {
      await reportLockHolders(client);
    }
  } finally {
    if (lockTimeoutSet) {
      await client.query("RESET lock_timeout").catch((error: unknown) => {
        cleanupError ??= error;
      });
    }
    if (lockAcquired) {
      await releaseAllSchemaBootstrapAdvisoryLocks(client).catch((error: unknown) => {
        cleanupError ??= error;
      });
    }
    // Session advisory locks make concurrent index bootstrap possible; discard the client so no session state returns to app traffic.
    client.release(operationError ?? cleanupError ?? DISCARD_SCHEMA_BOOTSTRAP_CLIENT);
  }

  if (operationError) {
    throw operationError;
  }
  if (cleanupError) {
    throw cleanupError;
  }
  return unlogged;
}

function schemaBootstrapLockTimeoutSetting(options: SchemaBootstrapOptions): string {
  if (options.lockTimeoutMs === undefined) {
    return SCHEMA_BOOTSTRAP_LOCK_TIMEOUT_SETTING;
  }

  return `${positiveIntegerMsOrDefault(options.lockTimeoutMs, 0, "lockTimeoutMs")}ms`;
}

function positiveIntegerMsOrDefault(value: number | undefined, defaultValue: number, label: string): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer number of milliseconds.`);
  }

  return value;
}

function nonNegativeIntegerMsOrDefault(value: number | undefined, defaultValue: number, label: string): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer number of milliseconds.`);
  }

  return value;
}

type SchemaBootstrapRetryCondition = Readonly<{
  condition: "deadlock" | "lock_timeout" | "query_wait_timeout" | "advisory_lock_query_timeout";
  code: "40P01" | "55P03" | "08P01" | "none";
}>;

function classifyPostgresSchemaBootstrapRetryableError(error: unknown): SchemaBootstrapRetryCondition | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const errorLike = error as { code?: unknown; message?: unknown; cause?: unknown };
  if (errorLike.code === "40P01") {
    return { condition: "deadlock", code: "40P01" };
  }

  if (
    errorLike.code === "55P03" ||
    (typeof errorLike.message === "string" && errorLike.message.includes("canceling statement due to lock timeout"))
  ) {
    return { condition: "lock_timeout", code: errorLike.code === "55P03" ? "55P03" : "none" };
  }

  if (
    errorLike.code === "08P01" &&
    typeof errorLike.message === "string" &&
    errorLike.message.includes("query_wait_timeout")
  ) {
    return { condition: "query_wait_timeout", code: "08P01" };
  }

  if (error instanceof SchemaBootstrapLockQueryTimeoutError) {
    return { condition: "advisory_lock_query_timeout", code: "none" };
  }

  return classifyPostgresSchemaBootstrapRetryableError(errorLike.cause);
}

async function acquireSchemaBootstrapLock(
  client: PgPoolClient,
  options: SchemaBootstrapOptions,
): Promise<SchemaBootstrapLockAcquisition> {
  const waitTimeoutMs = positiveIntegerMsOrDefault(
    options.lockAcquisitionTimeoutMs,
    SCHEMA_BOOTSTRAP_LOCK_WAIT_TIMEOUT_MS,
    "lockAcquisitionTimeoutMs",
  );
  const startedAt = Date.now();
  const deadlineAt = startedAt + waitTimeoutMs;
  let attempts = 0;
  let retryDelayMs = SCHEMA_BOOTSTRAP_LOCK_INITIAL_RETRY_DELAY_MS;
  let advisoryLockId = schemaBootstrapAdvisoryLockDescription();
  const queryTimeoutMs = positiveIntegerMsOrDefault(
    options.lockQueryTimeoutMs,
    SCHEMA_BOOTSTRAP_LOCK_QUERY_TIMEOUT_MS,
    "lockQueryTimeoutMs",
  );

  while (Date.now() < deadlineAt) {
    attempts += 1;
    const result = await querySchemaBootstrapLock(client, queryTimeoutMs);
    advisoryLockId = result.rows[0]?.advisory_lock_id ?? advisoryLockId;
    if (result.rows[0]?.acquired === true) {
      return { attempts, waited: attempts > 1 };
    }

    const remainingBudgetMs = deadlineAt - Date.now();
    if (remainingBudgetMs <= 0) {
      break;
    }

    await sleep(Math.min(retryDelayMs, remainingBudgetMs));
    retryDelayMs = Math.min(retryDelayMs * 2, SCHEMA_BOOTSTRAP_LOCK_MAX_RETRY_DELAY_MS);
  }

  const elapsedMs = Date.now() - startedAt;
  throw new Error(
    `Schema bootstrap lock was not acquired within ${waitTimeoutMs}ms ` +
      `after ${attempts} attempts (elapsed ${elapsedMs}ms, advisory lock ${advisoryLockId}). ` +
      "Another deploy may still be applying schema changes; retry after the older bootstrap finishes or inspect active database sessions if this persists.",
  );
}

async function releaseAllSchemaBootstrapAdvisoryLocks(client: PgPoolClient): Promise<void> {
  await client.query("SELECT pg_advisory_unlock_all()");
}

async function querySchemaBootstrapLock(
  client: PgPoolClient,
  queryTimeoutMs: number,
): Promise<Readonly<{ rows: readonly Readonly<{ acquired: boolean; advisory_lock_id: string }>[] }>> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const lockQuery = client.query<Readonly<{ acquired: boolean; advisory_lock_id: string }>>(
    `SELECT
       pg_try_advisory_lock(hashtextextended(($1::text || ':' || current_database()), 0)) AS acquired,
       hashtextextended(($1::text || ':' || current_database()), 0)::text AS advisory_lock_id`,
    [SCHEMA_BOOTSTRAP_ADVISORY_LOCK_NAMESPACE],
  );
  lockQuery.catch(() => undefined);

  try {
    return await Promise.race([
      lockQuery,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new SchemaBootstrapLockQueryTimeoutError(queryTimeoutMs, schemaBootstrapAdvisoryLockDescription()));
        }, queryTimeoutMs);
      }),
    ]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

function schemaBootstrapAdvisoryLockDescription(): string {
  return `${SCHEMA_BOOTSTRAP_ADVISORY_LOCK_NAMESPACE}:current_database()`;
}

class SchemaBootstrapLockQueryTimeoutError extends Error {
  constructor(queryTimeoutMs: number, advisoryLockId: string) {
    super(
      `Schema bootstrap advisory lock query exceeded ${queryTimeoutMs}ms before returning ` +
        `(advisory lock ${advisoryLockId}). The connection will be discarded and retried.`,
    );
    this.name = "SchemaBootstrapLockQueryTimeoutError";
  }
}

function createSchemaMigrationsTableSql(): string {
  return `CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (
  migration_id text PRIMARY KEY,
  description text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;
}

async function applySchemaMigration(client: PgPoolClient, migration: BcSchemaMigration): Promise<void> {
  const { dataStep } = migration;
  if (dataStep && migration.statements.some((statement) => CONCURRENTLY_KEYWORD_RE.test(statement))) {
    throw new Error(
      `Schema migration ${migration.migrationId} has a data step, so its statements run in a transaction and cannot use CONCURRENTLY.`,
    );
  }

  const existing = await client.query(`SELECT 1 FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = $1`, [
    migration.migrationId,
  ]);
  if (existing.rows.length > 0) {
    return;
  }

  if (!dataStep) {
    await applyStatementsAndLedgerRow(client, migration);
    return;
  }

  await client.query("BEGIN");
  try {
    await dataStep(concurrentlyRefusingMigrationClient(client, migration.migrationId));
    await applyStatementsAndLedgerRow(client, migration);
    assertPgCommitted(await client.query("COMMIT"));
  } catch (error) {
    // The bootstrap client is discarded with this error, which also ends the transaction if ROLLBACK fails.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function applyStatementsAndLedgerRow(client: PgPoolClient, migration: BcSchemaMigration): Promise<void> {
  for (const statement of migration.statements) {
    const indexName = concurrentlyCreatedIndexName(statement);
    if (indexName === undefined) {
      await client.query(statement);
      continue;
    }

    // A build that was interrupted leaves an invalid index, which IF NOT EXISTS would accept as done.
    const interrupted = (await readInvalidIndexes(client)).find((index) => index.name === indexName);
    if (interrupted && !interrupted.building) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${indexName.replaceAll('"', '""')}"`);
    }
    await client.query(statement);
    if ((await readInvalidIndexes(client)).some((index) => index.name === indexName)) {
      throw new Error(
        `Schema migration ${migration.migrationId} left index ${indexName} invalid, so it is not recorded.`,
      );
    }
  }

  await client.query(
    `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (migration_id, description, applied_at)
     VALUES ($1, $2, now())`,
    [migration.migrationId, migration.description],
  );
}

export function concurrentlyCreatedIndexName(statement: string): string | undefined {
  const name = CONCURRENT_INDEX_CREATE_RE.exec(statement)?.[1];
  if (name === undefined) return undefined;
  const identifier = name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name.toLowerCase();
  // PostgreSQL stores at most 63 bytes of an identifier.
  return Buffer.from(identifier).subarray(0, 63).toString();
}

/** A build that another role runs hides its table, so it counts as building every index. */
async function readInvalidIndexes(
  client: PgPoolClient,
): Promise<readonly Readonly<{ name: string; building: boolean }>[]> {
  const result = await client.query<Readonly<{ name: string; building: boolean }>>(INVALID_INDEXES_SQL);
  return result.rows;
}

/** Names the oldest sessions that hold a table lock, one of which the schema SQL most likely waited for. */
async function reportLockHolders(client: PgPoolClient): Promise<void> {
  try {
    const { rows } = await client.query(LOCK_HOLDERS_SQL);
    for (const session of rows) {
      console.log(`Schema bootstrap found a session that holds table locks: ${JSON.stringify(session)}`);
    }
  } catch {
    // The lock timeout itself is what the bootstrap reports.
  }
}

type UnloggedTable = Readonly<{ name: string; is_given_up: boolean }>;

async function logProjectionTables(
  client: PgPoolClient,
  times: NonNullable<SchemaBootstrapOptions["logTables"]>,
): Promise<readonly UnloggedTable[]> {
  const unlogged = async () => (await client.query<UnloggedTable>(UNLOGGED_TABLES_SQL)).rows;
  const before = await unlogged();
  if (before.length === 0 || times === "count") return before;
  if (times !== "all" && Date.now() >= times.beginUntil) return before;
  const forMs = times === "all" ? 0 : Math.max(1, Math.ceil(times.endAt - Date.now()));
  await client.query(`SET statement_timeout TO '${forMs}ms'`);
  try {
    await client.query(LOG_TABLES_SQL);
  } catch (error) {
    // The time can also be up between two tables.
    if ((error as { code?: unknown }).code !== "57014") throw error;
  }
  await client.query("RESET statement_timeout");
  return unlogged();
}

/** The deployment finds the line by its beginning, and the native bootstrap says the same. */
function unloggedTablesLine(contextName: string, tables: readonly UnloggedTable[], isAskedToLog: boolean): string {
  const given = tables.filter((table) => table.is_given_up).map(({ name }) => name);
  const others = tables.filter((table) => !table.is_given_up).map(({ name }) => name);
  const first = others.slice(0, 5).join(", ") + (others.length > 5 ? ` and ${others.length - 5} more` : "");
  return [
    `[unlogged-tables] ${contextName}: ${tables.length} left, which a database crash empties.`,
    ...(given.length > 0 ? [`Too slow to log in a release, and no later one tries again: ${given.join(", ")}.`] : []),
    ...(others.length > 0 ? [`${isAskedToLog ? "Left to the next release" : "Not logged here"}: ${first}.`] : []),
  ].join(" ");
}

/** Only reports: rebuilding a large index here could outlast the bootstrap Job. */
async function reportInvalidIndexes(client: PgPoolClient): Promise<void> {
  for (const index of await readInvalidIndexes(client)) {
    if (index.building) continue;
    console.warn(
      `Schema bootstrap found invalid index ${index.name}. Queries do not use it. Rebuild it with REINDEX INDEX CONCURRENTLY, or drop it if its name ends in _ccnew or _ccold.`,
    );
  }
}

function concurrentlyRefusingMigrationClient(client: PgPoolClient, migrationId: string): BcSchemaMigrationClient {
  const eventStore = createPostgresEventStore({ pool: client as unknown as PgTransactionalPool });
  return {
    async query<Row = Record<string, unknown>>(text: string, values?: readonly unknown[]) {
      if (CONCURRENTLY_KEYWORD_RE.test(text)) {
        throw new Error(
          `Schema migration ${migrationId} data step SQL cannot use CONCURRENTLY inside the migration transaction.`,
        );
      }

      return client.query<Row>(text, values);
    },
    appendToStreamsInTransaction: (inputs) => eventStore.appendToStreamsInTransaction(client, inputs),
  };
}

function removeEventCoreMigrationStatements(schemaSql: string): string {
  let result = schemaSql;
  for (const statement of [
    eventStoreTableUpgradeSql,
    eventStoreEventsBackfillSql,
    eventStoreEventsContextNotNullSql,
    ...eventStoreEventsReadIndexStatements.map((statement) => statement.boot),
    eventStoreWriteHotFillfactorLockTimeoutSql,
    eventStoreStreamsFillfactorSql,
    eventProjectionCheckpointsFillfactorSql,
    ...ownerStreamReservationMigration.statements,
  ]) {
    result = result.replace(statement, "");
  }

  return result
    .split("\n")
    .filter((line, index, lines) => line.trim().length > 0 || lines[index - 1]?.trim().length > 0)
    .join("\n")
    .trim();
}
