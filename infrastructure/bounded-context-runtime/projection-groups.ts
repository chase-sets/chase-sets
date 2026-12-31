import type {
  BcProjectionGroup,
  BcProjectionGroupResetStrategy,
  BcSubscriptionHandlerKind,
} from "@chase-sets/bounded-context-module";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import { compareGlobalPosition, type GlobalPosition } from "@chase-sets/event-core/storage";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ProjectionDrainMemory } from "./projection-drain-memory";
import { withProjectionTransaction } from "./projection-transactions";
import { PROJECTION_GROUP_GENERATIONS_TABLE, PROJECTION_GROUP_REVISIONS_TABLE, SQL_IDENTIFIER_RE } from "./schema";
import type {
  ContextSubscriptionRunner,
  ContextSubscriptionStatus,
  MountedContextRuntimeEntry,
  SubscriptionReplayState,
} from "./subscriptions";
import {
  drainContextProcesses,
  NativeHostSubscriptionError,
  projectionDependencyWaitEventId,
  resolveDeferredProjectionNames,
  resolveModuleSubscriptions,
  sortSubscriptionRunners,
  subscriptionCheckpointsRequireRecoverySql,
} from "./subscriptions";

// Status-refresh fan-out is nested (groups x each group's subscription runners),
// so this bound squares: at 4 it demanded up to 4 x 4 = 16 concurrent status
// queries against the DOKS staging control pool (DATABASE_POOL_MAX=6),
// starving the readiness SELECT 1 and auth/actor traffic and flapping both API
// replicas to 503 under battery load (#4768). At 2 the single in-flight refresh
// (coalesced at the route) tops out at 2 x 2 = 4 concurrent queries, reserving
// >=2 pooled connections for readiness and auth. This throttles a read-only
// status snapshot, not projection draining (owned by the worker), so backlog
// throughput is unaffected.
const PROJECTION_STATUS_REFRESH_CONCURRENCY = 2;

type ProjectionGroupRevisionRow = Readonly<{
  projection_revision: unknown;
}>;

type ProjectionGroupRevisionAndGenerationRow = ProjectionGroupRevisionRow &
  Readonly<{
    generation_active_generation: unknown;
    generation_rebuilding_generation: unknown;
    generation_state: unknown;
    generation_started_at: unknown;
    generation_target_projection_revision: unknown;
    subscription_recovery_required: boolean;
  }>;

type ProjectionGroupGenerationRow = Readonly<{
  active_generation: unknown;
  rebuilding_generation: unknown;
  state: unknown;
}>;

export type ProjectionGroupGenerationState = "active" | "rebuilding" | "failed";

export type ProjectionGroupGeneration = Readonly<{
  activeGeneration: string;
  rebuildingGeneration: string | null;
  state: ProjectionGroupGenerationState;
}>;

// A failed cutover clears rebuilding_generation, so its number can be reused.
// Preserve PostgreSQL microseconds as text to distinguish those attempts.
export type ProjectionGroupRevisionSyncToken = Readonly<{ generation: string; startedAt: string }>;

type ProjectionGroupRevisionSyncCapture =
  | ProjectionGroupRevisionSyncToken
  | Readonly<{ activeGeneration: string }>
  | null
  | undefined;

export type ProjectionGroupStatusRefreshOptions = Readonly<{
  captureRevisionSyncToken?: boolean;
}>;

export type ContextProjectionGroupStatus = Readonly<{
  projectionName: string;
  handlerKind?: BcSubscriptionHandlerKind;
  projectionRevision: number;
  storedProjectionRevision: number | null;
  revisionStale: boolean;
  recoveryRequired?: boolean;
  targetContextName: string;
  sourceContextNames: readonly string[];
  ownedTables: readonly string[];
  requiredDuringBootstrap: boolean;
  initialized: boolean;
  caughtUp: boolean;
  state: SubscriptionReplayState;
  lastError: string | null;
  outstandingEventCount: string;
  sourceLagEventCount?: string;
  applicableLagEstimate?: string | null;
  blockedStreamCount: number;
  poisonEventCount: number;
  updatedAt: string;
  subscriptions: readonly ContextSubscriptionStatus[];
}>;

export type RefreshedContextProjectionGroupStatus = ContextProjectionGroupStatus &
  Readonly<{
    revisionSyncToken?: ProjectionGroupRevisionSyncCapture;
    rebuildingProjectionRevision?: number | null;
  }>;

export type ProjectionReplayContextSummary = Readonly<{
  contextName: string;
  totalGroups: number;
  requiredGroups: number;
  initializedGroups: number;
  caughtUpGroups: number;
  behindGroups: number;
  staleGroups: number;
  runningGroups: number;
  errorGroups: number;
  outstandingEventCount: string;
  sourceLagEventCount?: string;
  applicableLagEstimate?: string | null;
}>;

export type ProjectionReplaySummary = Readonly<{
  status: "ok" | "degraded";
  totalGroups: number;
  requiredGroups: number;
  initializedGroups: number;
  caughtUpGroups: number;
  behindGroups: number;
  staleGroups: number;
  runningGroups: number;
  errorGroups: number;
  outstandingEventCount: string;
  sourceLagEventCount?: string;
  applicableLagEstimate?: string | null;
  contexts: readonly ProjectionReplayContextSummary[];
}>;

export type ContextProjectionGroup = Readonly<{
  projectionName: string;
  handlerKind?: BcSubscriptionHandlerKind;
  projectionRevision: number;
  targetContextName: string;
  sourceContextNames: readonly string[];
  sourceContextMount?: BcProjectionGroup["sourceContextMount"];
  optionalSourceContextNames: readonly string[];
  ownedTables: readonly string[];
  sideEffectOnly?: boolean;
  independentSources?: boolean;
  resetStrategy?: BcProjectionGroupResetStrategy;
  hasCustomReset?: boolean;
  requiredDuringBootstrap: boolean;
  subscriptionRunners: readonly ContextSubscriptionRunner[];
  targetPool?: PgTransactionalPool;
  getResetGroups?: () => readonly ContextProjectionGroup[];
  reset: (context?: ProjectionRunContext, options?: ProjectionResetOptions) => Promise<void>;
  getStatus: () => ContextProjectionGroupStatus;
  refreshStatus: (options?: ProjectionGroupStatusRefreshOptions) => Promise<RefreshedContextProjectionGroupStatus>;
  // null captures absence; undefined cannot authorize completion.
  markRevisionSynced: (
    expectedToken: ProjectionGroupRevisionSyncCapture,
    context?: ProjectionRunContext,
  ) => Promise<void>;
  startGenerationRebuild?: (context?: ProjectionRunContext) => Promise<ProjectionGroupRevisionSyncToken>;
  completeGenerationRebuild?: (
    expectedToken: ProjectionGroupRevisionSyncToken,
    context?: ProjectionRunContext,
  ) => Promise<void>;
  failGenerationRebuild?: (
    expectedToken: ProjectionGroupRevisionSyncToken,
    context?: ProjectionRunContext,
  ) => Promise<void>;
}>;

/** Runs projection work while the caller-owned group lease is held. */
export type ProjectionGroupLeaseRunner = <T>(
  group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName">,
  signal: AbortSignal | undefined,
  work: (context: ProjectionRunContext) => Promise<T>,
) => Promise<T>;

type ProjectionResetOptions = Readonly<{
  db?: PgQueryable;
  ownedTablesAlreadyTruncated?: boolean;
}>;

function assertSqlIdentifier(identifier: string): string {
  if (!SQL_IDENTIFIER_RE.test(identifier)) {
    throw new Error(`Invalid SQL identifier "${identifier}". Use letters, numbers, and underscores only.`);
  }

  return identifier;
}

function assertProjectionRevision(value: number | undefined): number {
  const revision = value ?? 1;

  if (!Number.isInteger(revision) || revision < 1) {
    throw new Error("projectionRevision must be a positive integer.");
  }

  return revision;
}

async function loadProjectionGroupRevision(
  db: PgTransactionalPool,
  targetContextName: string,
  projectionName: string,
  captureRevisionSyncToken: boolean,
  checkpointKeys: readonly string[],
): Promise<
  Readonly<{
    revision: number | null;
    revisionSyncToken: ProjectionGroupRevisionSyncCapture;
    resetRequired: boolean;
    rebuildingProjectionRevision: number | null | undefined;
  }>
> {
  // Capture recovery evidence and the generation token in the same statement snapshot.
  const checkRecovery = checkpointKeys.length > 0;
  const result = captureRevisionSyncToken
    ? await db.query<ProjectionGroupRevisionAndGenerationRow>(
        `SELECT revision.projection_revision,
                generation.active_generation AS generation_active_generation,
                generation.rebuilding_generation AS generation_rebuilding_generation,
                generation.state AS generation_state,
                generation.target_projection_revision AS generation_target_projection_revision,
                generation.started_at::text AS generation_started_at,
                ${checkRecovery ? subscriptionCheckpointsRequireRecoverySql(3) : "FALSE"} AS subscription_recovery_required
         FROM (VALUES ($1::text, $2::text)) AS requested(target_context_name, projection_name)
         LEFT JOIN ${PROJECTION_GROUP_REVISIONS_TABLE} AS revision
           ON revision.target_context_name = requested.target_context_name
          AND revision.projection_name = requested.projection_name
         LEFT JOIN ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
           ON generation.target_context_name = requested.target_context_name
          AND generation.projection_name = requested.projection_name`,
        checkRecovery ? [targetContextName, projectionName, checkpointKeys] : [targetContextName, projectionName],
      )
    : await db.query<ProjectionGroupRevisionRow>(
        `SELECT revision.projection_revision
         FROM ${PROJECTION_GROUP_REVISIONS_TABLE} AS revision
         WHERE revision.target_context_name = $1
           AND revision.projection_name = $2`,
        [targetContextName, projectionName],
      );

  const row = result.rows[0];
  const revision = row?.projection_revision == null ? null : assertProjectionRevision(Number(row.projection_revision));
  if (!captureRevisionSyncToken || !row) {
    return { revision, revisionSyncToken: undefined, resetRequired: false, rebuildingProjectionRevision: undefined };
  }

  const generationRow = row as ProjectionGroupRevisionAndGenerationRow;
  const generation = parseProjectionGroupGeneration({
    active_generation: generationRow.generation_active_generation,
    rebuilding_generation: generationRow.generation_rebuilding_generation,
    state: generationRow.generation_state,
  });

  return {
    revision,
    resetRequired: generation?.state === "failed" || generationRow.subscription_recovery_required === true,
    rebuildingProjectionRevision:
      generation?.state === "rebuilding"
        ? generationRow.generation_target_projection_revision == null
          ? null
          : assertProjectionRevision(Number(generationRow.generation_target_projection_revision))
        : undefined,
    revisionSyncToken:
      generationRow.generation_active_generation === null &&
      generationRow.generation_rebuilding_generation === null &&
      generationRow.generation_state === null
        ? null
        : generation?.state === "rebuilding"
          ? (parseProjectionGroupRevisionSyncToken({
              generation: generation.rebuildingGeneration,
              startedAt: generationRow.generation_started_at,
            }) ?? undefined)
          : generation?.state === "active"
            ? { activeGeneration: generation.activeGeneration }
            : undefined,
  };
}

export async function loadProjectionGroupGeneration(
  db: PgQueryable,
  input: Readonly<{ targetContextName: string; projectionName: string }>,
): Promise<ProjectionGroupGeneration | null> {
  const result = await db.query<ProjectionGroupGenerationRow>(
    `SELECT generation.active_generation,
            generation.rebuilding_generation,
            generation.state
     FROM ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
     WHERE generation.target_context_name = $1
       AND generation.projection_name = $2`,
    [input.targetContextName, input.projectionName],
  );

  return result.rows[0] ? parseProjectionGroupGeneration(result.rows[0]) : null;
}

/**
 * A SQL predicate that is true while a projection group's rows can be missing:
 * its first replay or a rebuild has not finished, or a crash emptied its
 * unlogged tables and recovery has not begun. A reader whose decision must not
 * relax on a missing row evaluates it in the same statement as the row, because
 * a reset commits the generation mark together with the emptied tables. A group
 * has an active generation only once it has caught up with no stream blocked.
 */
export function projectionGroupRowsIncompleteSql(
  parameters: Readonly<{ targetContextName: number; projectionName: number; checkpointKeys: number }>,
): string {
  return `(NOT EXISTS (
    SELECT 1
    FROM ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
    WHERE generation.target_context_name = $${parameters.targetContextName}
      AND generation.projection_name = $${parameters.projectionName}
      AND generation.state = 'active'
  ) OR ${subscriptionCheckpointsRequireRecoverySql(parameters.checkpointKeys)})`;
}

function parseProjectionGroupGeneration(row: unknown): ProjectionGroupGeneration | null {
  if (!isRecordWithExactKeys(row, ["active_generation", "rebuilding_generation", "state"])) {
    return null;
  }

  const activeGeneration = parsePositiveDecimalString(row.active_generation);
  const rebuildingGeneration =
    row.rebuilding_generation === null ? null : parsePositiveDecimalString(row.rebuilding_generation);
  const state = row.state;
  if (
    activeGeneration === null ||
    (row.rebuilding_generation !== null && rebuildingGeneration === null) ||
    (state !== "active" && state !== "rebuilding" && state !== "failed") ||
    (state === "rebuilding") !== (rebuildingGeneration !== null) ||
    (rebuildingGeneration !== null && BigInt(rebuildingGeneration) <= BigInt(activeGeneration))
  ) {
    return null;
  }

  return { activeGeneration, rebuildingGeneration, state };
}

function isRecordWithExactKeys(value: unknown, expectedKeys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const keys = Object.keys(value).sort();
  const sortedExpectedKeys = [...expectedKeys].sort();
  return keys.length === sortedExpectedKeys.length && keys.every((key, index) => key === sortedExpectedKeys[index]);
}

function parsePositiveDecimalString(value: unknown): string | null {
  if (typeof value === "bigint") {
    return value > 0n ? value.toString() : null;
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    return null;
  }
  return value;
}

function parseProjectionGroupRevisionSyncToken(value: unknown): ProjectionGroupRevisionSyncToken | null {
  if (
    !isRecordWithExactKeys(value, ["generation", "startedAt"]) ||
    typeof value.generation !== "string" ||
    parsePositiveDecimalString(value.generation) === null ||
    typeof value.startedAt !== "string" ||
    !Number.isFinite(Date.parse(value.startedAt))
  ) {
    return null;
  }
  return Object.freeze({ generation: value.generation, startedAt: value.startedAt });
}

function assertProjectionGroupRevisionSyncToken(value: unknown): ProjectionGroupRevisionSyncToken {
  const token = parseProjectionGroupRevisionSyncToken(value);
  if (token === null)
    throw new Error("Projection group rebuild token requires a positive decimal generation and its start timestamp.");
  return token;
}

async function saveProjectionGroupRevision(
  db: PgQueryable,
  targetContextName: string,
  projectionName: string,
  projectionRevision: number,
): Promise<void> {
  await db.query(
    `INSERT INTO ${PROJECTION_GROUP_REVISIONS_TABLE} (
       target_context_name,
       projection_name,
       projection_revision,
       updated_at
     ) VALUES ($1, $2, $3, now())
     ON CONFLICT (target_context_name, projection_name)
     DO UPDATE SET
       projection_revision = EXCLUDED.projection_revision,
       updated_at = EXCLUDED.updated_at`,
    [targetContextName, projectionName, assertProjectionRevision(projectionRevision)],
  );
}

async function startProjectionGroupGenerationRebuild(
  db: PgQueryable,
  group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName" | "projectionRevision">,
  context?: ProjectionRunContext,
): Promise<ProjectionGroupRevisionSyncToken> {
  context?.throwIfLeaseLost?.();
  const result = await db.query<Readonly<{ rebuilding_generation: unknown; started_at: unknown }>>(
    `INSERT INTO ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation (
       target_context_name,
       projection_name,
       active_generation,
       rebuilding_generation,
       target_projection_revision,
       previous_generation,
       previous_generation_retain_until,
       state,
       operation_id,
       started_at,
       cutover_at,
       updated_at
     ) VALUES ($1, $2, 1, 2, $4, NULL, NULL, 'rebuilding', $3, clock_timestamp(), NULL, now())
     ON CONFLICT (target_context_name, projection_name)
     DO UPDATE SET
       rebuilding_generation = GREATEST(
         generation.active_generation,
         COALESCE(generation.rebuilding_generation, generation.active_generation)
       ) + 1,
       state = 'rebuilding',
       target_projection_revision = EXCLUDED.target_projection_revision,
       operation_id = EXCLUDED.operation_id,
       started_at = GREATEST(EXCLUDED.started_at, generation.started_at + interval '1 microsecond'),
       cutover_at = NULL,
       updated_at = EXCLUDED.updated_at
     RETURNING rebuilding_generation, started_at::text`,
    [group.targetContextName, group.projectionName, context?.operationId ?? null, group.projectionRevision],
  );
  return assertProjectionGroupRevisionSyncToken({
    generation: String(result.rows[0]?.rebuilding_generation),
    startedAt: result.rows[0]?.started_at,
  });
}

async function completeProjectionGroupGenerationRebuild(
  db: PgQueryable,
  group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName" | "projectionRevision">,
  expectedToken: ProjectionGroupRevisionSyncToken,
  context?: ProjectionRunContext,
): Promise<boolean> {
  context?.throwIfLeaseLost?.();
  const result = await db.query(
    `UPDATE ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
     SET previous_generation = generation.active_generation,
       previous_generation_retain_until = now() + interval '7 days',
       active_generation = generation.rebuilding_generation,
       rebuilding_generation = NULL,
       state = 'active',
       operation_id = $5,
       cutover_at = now(),
       updated_at = now()
     WHERE generation.target_context_name = $1
       AND generation.projection_name = $2
       AND generation.state = 'rebuilding'
       AND generation.rebuilding_generation = $3::bigint
       AND generation.started_at = $4::timestamptz
       AND generation.target_projection_revision = $6`,
    [
      group.targetContextName,
      group.projectionName,
      assertProjectionGroupRevisionSyncToken(expectedToken).generation,
      expectedToken.startedAt,
      context?.operationId ?? null,
      group.projectionRevision,
    ],
  );
  return result.rowCount === 1;
}

async function failProjectionGroupGenerationRebuild(
  db: PgQueryable,
  group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName">,
  expectedToken: ProjectionGroupRevisionSyncToken,
  context?: ProjectionRunContext,
): Promise<void> {
  await db.query(
    `UPDATE ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
     SET rebuilding_generation = NULL,
       state = 'failed',
       operation_id = $5,
       updated_at = now()
     WHERE generation.target_context_name = $1
       AND generation.projection_name = $2
       AND generation.state = 'rebuilding'
       AND generation.rebuilding_generation = $3::bigint
       AND generation.started_at = $4::timestamptz`,
    [
      group.targetContextName,
      group.projectionName,
      assertProjectionGroupRevisionSyncToken(expectedToken).generation,
      expectedToken.startedAt,
      context?.operationId ?? null,
    ],
  );
}

async function markProjectionGroupRebuilding(
  db: PgQueryable,
  group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName" | "projectionRevision">,
  context: ProjectionRunContext | undefined,
  expectedToken?: ProjectionGroupRevisionSyncToken,
): Promise<ProjectionGroupRevisionSyncToken> {
  context?.throwIfLeaseLost?.();
  if (expectedToken !== undefined) {
    const token = assertProjectionGroupRevisionSyncToken(expectedToken);
    const result = await db.query<Readonly<{ rebuilding_generation: unknown; started_at: unknown }>>(
      `SELECT generation.rebuilding_generation, generation.started_at::text
       FROM ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
       WHERE generation.target_context_name = $1
         AND generation.projection_name = $2
         AND generation.state = 'rebuilding'
         AND generation.rebuilding_generation = $3::bigint
         AND generation.started_at = $4::timestamptz
         AND generation.target_projection_revision = $5
       FOR UPDATE`,
      [group.targetContextName, group.projectionName, token.generation, token.startedAt, group.projectionRevision],
    );
    if (!result.rows[0]) {
      throw new Error(
        `Projection group '${group.targetContextName}.${group.projectionName}' rejected stale rebuild token '${token.generation}@${token.startedAt}'.`,
      );
    }
    return expectedToken;
  }

  return startProjectionGroupGenerationRebuild(db, group, context);
}

async function settleProjectionGroupGeneration(
  db: PgQueryable,
  group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName" | "projectionRevision">,
  expectedToken: ProjectionGroupRevisionSyncCapture,
): Promise<boolean> {
  if (expectedToken === undefined) {
    return false;
  }
  if (expectedToken !== null && "activeGeneration" in expectedToken) {
    const result = await db.query(
      `SELECT generation.active_generation FROM ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
       WHERE generation.target_context_name = $1 AND generation.projection_name = $2
         AND generation.state = 'active' AND generation.rebuilding_generation IS NULL
         AND generation.active_generation = $3::bigint
       FOR UPDATE`,
      [group.targetContextName, group.projectionName, expectedToken.activeGeneration],
    );
    return result.rowCount === 1;
  }
  if (expectedToken === null) {
    const result = await db.query(
      `INSERT INTO ${PROJECTION_GROUP_GENERATIONS_TABLE} (
         target_context_name,
         projection_name,
         active_generation,
         rebuilding_generation,
         previous_generation,
         previous_generation_retain_until,
         state,
         operation_id,
         started_at,
         cutover_at,
         updated_at
       ) VALUES ($1, $2, 1, NULL, NULL, NULL, 'active', NULL, NULL, now(), now())
       ON CONFLICT (target_context_name, projection_name) DO NOTHING`,
      [group.targetContextName, group.projectionName],
    );
    return result.rowCount === 1;
  }

  const result = await db.query(
    `UPDATE ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
     SET active_generation = generation.rebuilding_generation,
         rebuilding_generation = NULL,
         state = 'active',
         cutover_at = now(),
         updated_at = now()
     WHERE generation.target_context_name = $1
       AND generation.projection_name = $2
       AND generation.state = 'rebuilding'
       AND generation.rebuilding_generation = $3::bigint
       AND generation.started_at = $4::timestamptz
       AND generation.target_projection_revision = $5`,
    [
      group.targetContextName,
      group.projectionName,
      assertProjectionGroupRevisionSyncToken(expectedToken).generation,
      expectedToken.startedAt,
      group.projectionRevision,
    ],
  );
  return result.rowCount === 1;
}

async function completeProjectionGroupRevision(
  pool: PgTransactionalPool,
  group: Pick<ContextProjectionGroup, "targetContextName" | "projectionName" | "projectionRevision">,
  expectedToken: ProjectionGroupRevisionSyncCapture,
  generationCutover: boolean,
  context?: ProjectionRunContext,
): Promise<void> {
  await withProjectionTransaction(pool, context, async (db) => {
    const rebuildingToken = expectedToken != null && "generation" in expectedToken ? expectedToken : null;
    const changed =
      generationCutover && rebuildingToken
        ? await completeProjectionGroupGenerationRebuild(db, group, rebuildingToken, context)
        : await settleProjectionGroupGeneration(db, group, expectedToken);
    if (!changed) {
      if (rebuildingToken) {
        const completed = await db.query(
          `SELECT generation.active_generation
           FROM ${PROJECTION_GROUP_GENERATIONS_TABLE} AS generation
           JOIN ${PROJECTION_GROUP_REVISIONS_TABLE} AS revision
             USING (target_context_name, projection_name)
           WHERE generation.target_context_name = $1 AND generation.projection_name = $2
             AND generation.state = 'active' AND generation.rebuilding_generation IS NULL
             AND generation.active_generation = $3::bigint AND generation.started_at = $4::timestamptz
             AND revision.projection_revision = $5
           FOR UPDATE OF generation, revision`,
          [
            group.targetContextName,
            group.projectionName,
            rebuildingToken.generation,
            rebuildingToken.startedAt,
            group.projectionRevision,
          ],
        );
        if (completed.rowCount === 1) return;
      }
      throw new Error(
        `Projection group '${group.targetContextName}.${group.projectionName}' rejected stale rebuild token or revision sync capture.`,
      );
    }
    await saveProjectionGroupRevision(db, group.targetContextName, group.projectionName, group.projectionRevision);
  });
}

async function cleanupExpiredProjectionGroupGenerationRetention(db: PgTransactionalPool): Promise<number> {
  const result = await db.query(
    `UPDATE ${PROJECTION_GROUP_GENERATIONS_TABLE}
     SET previous_generation = NULL,
         previous_generation_retain_until = NULL,
         updated_at = now()
     WHERE previous_generation_retain_until IS NOT NULL
       AND previous_generation_retain_until <= now()`,
  );

  return result.rowCount ?? 0;
}

function sumDecimalCounts(counts: readonly string[]): string {
  return counts.reduce((total, count) => total + BigInt(count), 0n).toString();
}

function resetContextWithoutStatementTimeout(context?: ProjectionRunContext): ProjectionRunContext | undefined {
  if (!context || context.statementTimeoutMs === undefined) {
    return context;
  }

  const { statementTimeoutMs, ...resetContext } = context;
  void statementTimeoutMs;
  return resetContext;
}

function createDefaultProjectionGroupReset(
  pool: PgTransactionalPool,
  ownedTables: readonly string[],
  resetStrategy: BcProjectionGroupResetStrategy | undefined,
  targetContextName: string,
  projectionName: string,
): (context?: ProjectionRunContext, options?: ProjectionResetOptions) => Promise<void> {
  for (const tableName of ownedTables) {
    assertSqlIdentifier(tableName);
  }

  if (ownedTables.length > 0 && !resetStrategy) {
    throw new Error(
      `Projection group '${targetContextName}.${projectionName}' owns read-model tables but does not declare resetStrategy.`,
    );
  }

  if (resetStrategy === "generation-cutover") {
    throw new Error(
      `Projection group '${targetContextName}.${projectionName}' declares generation-cutover, but no generation cutover adapter is configured yet.`,
    );
  }

  if (resetStrategy === "truncate-owned-tables") {
    return async (context, options) => {
      context?.throwIfLeaseLost?.();
      const truncateOwnedTables = async (db: PgQueryable) => {
        if (ownedTables.length === 0 || options?.ownedTablesAlreadyTruncated) return;
        context?.throwIfLeaseLost?.();
        await db.query(`TRUNCATE TABLE ${ownedTables.map(assertSqlIdentifier).join(", ")}`);
      };
      if (options?.db) {
        await truncateOwnedTables(options.db);
        return;
      }
      await withProjectionTransaction(pool, context, truncateOwnedTables);
    };
  }

  return async (context) => {
    context?.throwIfLeaseLost?.();
  };
}

function sortProjectionGroups(groups: readonly ContextProjectionGroup[]): readonly ContextProjectionGroup[] {
  return [...groups].sort((left, right) => {
    const leftOrder = Math.min(...left.subscriptionRunners.map((runner) => runner.order), Number.MAX_SAFE_INTEGER);
    const rightOrder = Math.min(...right.subscriptionRunners.map((runner) => runner.order), Number.MAX_SAFE_INTEGER);

    if (leftOrder !== rightOrder) {
      return leftOrder - rightOrder;
    }

    if (left.targetContextName !== right.targetContextName) {
      return left.targetContextName.localeCompare(right.targetContextName);
    }

    return left.projectionName.localeCompare(right.projectionName);
  });
}

function resolveContextProjectionGroups(
  entry: MountedContextRuntimeEntry,
  subscriptionRunners: readonly ContextSubscriptionRunner[],
): readonly ContextProjectionGroup[] {
  const declaredGroups: readonly BcProjectionGroup[] =
    entry.module.buildProjectionGroups?.(entry.services) ??
    (entry.module.projectionGroups ?? []).map((group) => ({ ...group }));
  const declaredProjectionNames = new Set(declaredGroups.map((group) => group.projectionName));
  const localGroups: readonly BcProjectionGroup[] = (entry.projectionHandlerSets ?? [])
    .filter((projection) => !declaredProjectionNames.has(projection.projectionName))
    .map((projection) => ({
      projectionName: projection.projectionName,
      projectionRevision: 1,
      sourceContextNames: [entry.contextName],
      ownedTables: [],
      requiredDuringBootstrap: false,
    }));
  const runtimeGroups = [...declaredGroups, ...localGroups];

  const seenProjectionNames = new Set<string>();

  return runtimeGroups.map((group) => {
    if (seenProjectionNames.has(group.projectionName)) {
      throw new Error(`Context '${entry.contextName}' declared duplicate projection group '${group.projectionName}'.`);
    }
    seenProjectionNames.add(group.projectionName);

    const sourceContextNames = [...new Set(group.sourceContextNames)];
    const optionalSourceContextNames = [...new Set(group.optionalSourceContextNames ?? [])];
    const ownedTables = [...new Set(group.ownedTables)];
    const handlerKind = group.handlerKind ?? "projection";
    const projectionRevision = assertProjectionRevision(group.projectionRevision);
    if (group.sideEffectOnly && ownedTables.length > 0) {
      throw new Error(
        `Context '${entry.contextName}' projection group '${group.projectionName}' is side-effect-only and cannot own read-model tables: ${ownedTables.join(", ")}.`,
      );
    }
    const revisionState: {
      storedProjectionRevision: number | null;
      updatedAt: string;
      recoveryRequired: boolean;
    } = {
      storedProjectionRevision: null,
      updatedAt: new Date(0).toISOString(),
      recoveryRequired: false,
    };
    const revisionStale = () =>
      revisionState.storedProjectionRevision !== null && revisionState.storedProjectionRevision !== projectionRevision;
    const customReset = group.reset;
    const groupRunners = sortSubscriptionRunners(
      subscriptionRunners.filter(
        (runner) => runner.targetContextName === entry.contextName && runner.projectionName === group.projectionName,
      ),
    );
    const checkpointKeys = groupRunners.map((runner) => runner.checkpointKey);

    return {
      projectionName: group.projectionName,
      handlerKind,
      projectionRevision,
      targetContextName: entry.contextName,
      sourceContextNames,
      sourceContextMount: group.sourceContextMount,
      optionalSourceContextNames,
      ownedTables,
      sideEffectOnly: group.sideEffectOnly ?? false,
      independentSources: group.independentSources,
      resetStrategy: group.resetStrategy,
      hasCustomReset: Boolean(customReset),
      requiredDuringBootstrap: group.requiredDuringBootstrap ?? false,
      subscriptionRunners: groupRunners,
      targetPool: entry.pool,
      reset: customReset
        ? async (context, options) => {
            if (!options?.db) {
              throw new Error(
                `Projection group '${entry.contextName}.${group.projectionName}' requires the runtime-supplied transaction database.`,
              );
            }
            await customReset.execute(options.db, context);
          }
        : createDefaultProjectionGroupReset(
            entry.pool,
            ownedTables,
            group.resetStrategy,
            entry.contextName,
            group.projectionName,
          ),
      getStatus: () => ({
        projectionName: group.projectionName,
        handlerKind,
        projectionRevision,
        storedProjectionRevision: revisionState.storedProjectionRevision,
        revisionStale: revisionStale(),
        recoveryRequired: revisionState.recoveryRequired,
        targetContextName: entry.contextName,
        sourceContextNames,
        ownedTables,
        requiredDuringBootstrap: group.requiredDuringBootstrap ?? false,
        initialized: sourceContextNames.length === 0,
        caughtUp: sourceContextNames.length === 0,
        state: "caught-up",
        lastError: null,
        outstandingEventCount: "0",
        blockedStreamCount: 0,
        poisonEventCount: 0,
        updatedAt: revisionState.updatedAt,
        subscriptions: [],
      }),
      refreshStatus: async (options) => {
        const capturesToken = options?.captureRevisionSyncToken === true;
        const usesTruncateReset = group.resetStrategy === "truncate-owned-tables";
        const revision = await loadProjectionGroupRevision(
          entry.pool,
          entry.contextName,
          group.projectionName,
          capturesToken || usesTruncateReset,
          capturesToken && usesTruncateReset ? checkpointKeys : [],
        );
        revisionState.storedProjectionRevision = revision.revision;
        revisionState.recoveryRequired = usesTruncateReset && revision.resetRequired;
        revisionState.updatedAt = new Date().toISOString();
        const status: RefreshedContextProjectionGroupStatus = {
          projectionName: group.projectionName,
          handlerKind,
          projectionRevision,
          storedProjectionRevision: revisionState.storedProjectionRevision,
          revisionStale: revisionStale(),
          recoveryRequired: revisionState.recoveryRequired,
          targetContextName: entry.contextName,
          sourceContextNames,
          ownedTables,
          requiredDuringBootstrap: group.requiredDuringBootstrap ?? false,
          initialized: sourceContextNames.length === 0,
          caughtUp: sourceContextNames.length === 0,
          state: "caught-up",
          lastError: null,
          outstandingEventCount: "0",
          blockedStreamCount: 0,
          poisonEventCount: 0,
          updatedAt: revisionState.updatedAt,
          subscriptions: [],
        };
        return options?.captureRevisionSyncToken
          ? {
              ...status,
              revisionSyncToken: revision.revisionSyncToken,
              rebuildingProjectionRevision: revision.rebuildingProjectionRevision,
            }
          : status;
      },
      startGenerationRebuild: (context) =>
        startProjectionGroupGenerationRebuild(
          entry.pool,
          { targetContextName: entry.contextName, projectionName: group.projectionName, projectionRevision },
          context,
        ),
      completeGenerationRebuild: async (expectedToken, context) => {
        await completeProjectionGroupRevision(
          entry.pool,
          { targetContextName: entry.contextName, projectionName: group.projectionName, projectionRevision },
          expectedToken,
          true,
          context,
        );
        revisionState.storedProjectionRevision = projectionRevision;
        revisionState.recoveryRequired = false;
        revisionState.updatedAt = new Date().toISOString();
      },
      failGenerationRebuild: (expectedToken, context) =>
        failProjectionGroupGenerationRebuild(
          entry.pool,
          { targetContextName: entry.contextName, projectionName: group.projectionName },
          expectedToken,
          context,
        ),
      markRevisionSynced: async (expectedToken, context) => {
        await completeProjectionGroupRevision(
          entry.pool,
          { targetContextName: entry.contextName, projectionName: group.projectionName, projectionRevision },
          expectedToken,
          group.resetStrategy === "generation-cutover",
          context,
        );
        revisionState.storedProjectionRevision = projectionRevision;
        revisionState.recoveryRequired = false;
        revisionState.updatedAt = new Date().toISOString();
      },
    };
  });
}

export function resolveModuleProjectionGroups(
  mountedContexts: readonly MountedContextRuntimeEntry[],
  subscriptionRunners: readonly ContextSubscriptionRunner[],
): readonly ContextProjectionGroup[] {
  const groups: ContextProjectionGroup[] = [];
  const consumedCheckpointKeys = new Set<string>();
  const ownedTableOwners = new Map<string, string>();
  const mountedContextNames = new Set(mountedContexts.map((entry) => entry.contextName));

  for (const entry of mountedContexts) {
    if (entry.mountRole === "source-only") {
      continue;
    }

    const contextGroups = resolveContextProjectionGroups(entry, subscriptionRunners);
    const deferredProjectionNames = resolveDeferredProjectionNames(entry, contextGroups);

    for (const group of contextGroups) {
      if (group.sourceContextNames.length === 0) {
        throw new Error(
          `Context '${entry.contextName}' projection group '${group.projectionName}' must declare at least one source context.`,
        );
      }

      const optionalSourceContextNames = new Set(group.optionalSourceContextNames);
      const groupRunners = group.subscriptionRunners;
      const deferred = deferredProjectionNames.has(group.projectionName);
      if (
        !deferred &&
        group.sourceContextMount === "when-all-sources-mounted" &&
        !group.sourceContextNames.every((sourceContextName) => mountedContextNames.has(sourceContextName))
      ) {
        continue;
      }

      if (!deferred && groupRunners.length === 0) {
        const onlyUnmountedOptionalSources = group.sourceContextNames.every(
          (sourceContextName) =>
            optionalSourceContextNames.has(sourceContextName) && !mountedContextNames.has(sourceContextName),
        );
        if (onlyUnmountedOptionalSources) {
          continue;
        }
      }

      for (const tableName of group.ownedTables) {
        const ownershipKey = `${entry.contextName}.${tableName}`;
        const existingOwner = ownedTableOwners.get(ownershipKey);
        if (existingOwner && existingOwner !== group.projectionName) {
          throw new Error(
            `Context '${entry.contextName}' table '${tableName}' is owned by both projection groups '${existingOwner}' and '${group.projectionName}'. Each read-model table must have one projection group owner.`,
          );
        }
        ownedTableOwners.set(ownershipKey, group.projectionName);
      }

      if (deferred) {
        if (
          groupRunners.length > 0 ||
          entry.projectionHandlerSets.some((set) => set.projectionName === group.projectionName)
        ) {
          throw new Error(
            `Context '${entry.contextName}' deferred projection '${group.projectionName}' must not have runners or local handlers.`,
          );
        }
        const missingSources = group.sourceContextNames.filter(
          (source) =>
            !mountedContextNames.has(source) &&
            !optionalSourceContextNames.has(source) &&
            group.sourceContextMount !== "when-all-sources-mounted",
        );
        if (missingSources.length > 0) {
          throw new Error(
            `Context '${entry.contextName}' deferred projection '${group.projectionName}' sources are not mounted: ${missingSources.join(", ")}.`,
          );
        }
        continue;
      }

      const groupHandlerKind = group.handlerKind ?? "projection";
      const unexpectedHandlerKinds = [
        ...new Set(
          groupRunners.map((runner) => runner.handlerKind ?? "projection").filter((kind) => kind !== groupHandlerKind),
        ),
      ];
      const actualSources = [...new Set(groupRunners.map((runner) => runner.sourceContextName))];

      validateInlineApplyEligibility(entry.contextName, group, groupRunners);

      if (groupRunners.length === 0) {
        throw new Error(
          `Context '${entry.contextName}' projection group '${group.projectionName}' does not have any matching subscriptions.`,
        );
      }

      if (unexpectedHandlerKinds.length > 0) {
        throw new Error(
          `Context '${entry.contextName}' ${groupHandlerKind} group '${group.projectionName}' has mismatched subscription handler kind(s): ${unexpectedHandlerKinds.join(", ")}.`,
        );
      }

      const missingSources = group.sourceContextNames.filter(
        (sourceContextName) => !actualSources.includes(sourceContextName),
      );
      const unexpectedMissingSources = missingSources.filter(
        (sourceContextName) =>
          !optionalSourceContextNames.has(sourceContextName) || mountedContextNames.has(sourceContextName),
      );
      const unexpectedSources = actualSources.filter(
        (sourceContextName) => !group.sourceContextNames.includes(sourceContextName),
      );

      if (unexpectedMissingSources.length > 0 || unexpectedSources.length > 0) {
        throw new Error(
          `Context '${entry.contextName}' projection group '${group.projectionName}' sources do not match subscriptions. Missing: [${unexpectedMissingSources.join(", ")}]. Unexpected: [${unexpectedSources.join(", ")}].`,
        );
      }

      for (const runner of groupRunners) {
        consumedCheckpointKeys.add(runner.checkpointKey);
      }

      groups.push({
        ...group,
        getStatus: () => {
          const baseStatus = group.getStatus();
          const subscriptions = groupRunners.map((runner) => runner.getStatus());
          const initialized =
            !baseStatus.recoveryRequired &&
            subscriptions.length > 0 &&
            subscriptions.every((subscription) => subscription.initialized);
          const caughtUp =
            !baseStatus.recoveryRequired &&
            subscriptions.length > 0 &&
            subscriptions.every(
              (subscription) =>
                !subscription.recoveryRequired &&
                subscription.lastGlobalPosition === subscription.sourceHeadGlobalPosition &&
                subscription.blockedStreamCount === 0,
            );
          const recoveryRequired =
            baseStatus.recoveryRequired || subscriptions.some((subscription) => subscription.recoveryRequired);
          const blockedStreamCount = subscriptions.reduce(
            (total, subscription) => total + subscription.blockedStreamCount,
            0,
          );
          const poisonEventCount = subscriptions.reduce(
            (total, subscription) => total + subscription.poisonEventCount,
            0,
          );
          const outstandingEventCount = sumDecimalCounts(
            subscriptions.map((subscription) => subscription.outstandingEventCount),
          );
          const applicableLagEstimate = subscriptions.every(
            (subscription) => subscription.applicableLagEstimate !== null,
          )
            ? sumDecimalCounts(subscriptions.map((subscription) => subscription.applicableLagEstimate ?? "0"))
            : null;
          const state: SubscriptionReplayState = subscriptions.some((subscription) => subscription.state === "error")
            ? "error"
            : subscriptions.some((subscription) => subscription.state === "running")
              ? "running"
              : blockedStreamCount > 0 || subscriptions.some((subscription) => subscription.state === "degraded")
                ? "degraded"
                : caughtUp
                  ? "caught-up"
                  : "behind";
          const updatedAt = subscriptions.reduce(
            (latest, subscription) => (latest > subscription.updatedAt ? latest : subscription.updatedAt),
            new Date(0).toISOString(),
          );
          const lastError = subscriptions.find((subscription) => subscription.lastError)?.lastError ?? null;

          return {
            projectionName: group.projectionName,
            handlerKind: group.handlerKind ?? "projection",
            projectionRevision: group.projectionRevision,
            storedProjectionRevision: baseStatus.storedProjectionRevision,
            revisionStale: baseStatus.revisionStale,
            recoveryRequired,
            targetContextName: entry.contextName,
            sourceContextNames: group.sourceContextNames,
            ownedTables: group.ownedTables,
            requiredDuringBootstrap: group.requiredDuringBootstrap,
            initialized,
            caughtUp,
            state,
            lastError,
            outstandingEventCount,
            sourceLagEventCount: outstandingEventCount,
            applicableLagEstimate,
            blockedStreamCount,
            poisonEventCount,
            updatedAt: updatedAt > baseStatus.updatedAt ? updatedAt : baseStatus.updatedAt,
            subscriptions,
          };
        },
      });
    }
  }

  for (const runner of subscriptionRunners) {
    if (consumedCheckpointKeys.has(runner.checkpointKey)) {
      continue;
    }

    throw new Error(
      `Subscription '${runner.subscriptionName}' for context '${runner.targetContextName}' is missing a declared projection group for '${runner.projectionName}'.`,
    );
  }

  const resolvedGroups: readonly ContextProjectionGroup[] = sortProjectionGroups(groups).map((group) => ({
    ...group,
    getResetGroups: () => resolvedGroups.filter((candidate) => candidate.targetContextName === group.targetContextName),
  }));
  return resolvedGroups;
}

function validateInlineApplyEligibility(
  targetContextName: string,
  group: Pick<BcProjectionGroup, "projectionName" | "handlerKind" | "sourceContextNames" | "sideEffectOnly">,
  runners: readonly ContextSubscriptionRunner[],
): void {
  const inlineRunners = runners.filter((runner) => runner.inlineApply === true);
  if (inlineRunners.length === 0) {
    return;
  }

  const errorPrefix = `Context '${targetContextName}' projection group '${group.projectionName}' cannot enable inlineApply`;
  if ((group.handlerKind ?? "projection") === "reaction") {
    throw new Error(`${errorPrefix} because reaction handlers are never eligible for write-path projection apply.`);
  }
  if (group.sideEffectOnly) {
    throw new Error(
      `${errorPrefix} because side-effect-only handlers are never eligible for write-path projection apply.`,
    );
  }
  // Inline Apply only enforces same-stream predecessors. Global-strict order
  // needs a global predecessor barrier and must remain on the async runner.
  if (inlineRunners.some((runner) => runner.errorPolicy === "global-strict")) {
    throw new Error(`${errorPrefix} because global-strict projections require total global order.`);
  }
  if (
    group.sourceContextNames.length !== 1 ||
    group.sourceContextNames[0] !== targetContextName ||
    runners.length !== 1 ||
    inlineRunners[0]?.sourceContextName !== targetContextName
  ) {
    throw new Error(`${errorPrefix} unless it is a single-source, same-context projection.`);
  }
  if (
    inlineRunners.some((runner) => runner.checkpointBatchSize === 1 || runner.projectionCascadeChunkSize !== undefined)
  ) {
    throw new Error(`${errorPrefix} because cascade-capable projections must remain on the asynchronous runner.`);
  }
}

export async function syncProjectionGroup(
  group: ContextProjectionGroup,
  context?: ProjectionRunContext,
): Promise<void> {
  const refreshedStatus = await group.refreshStatus({ captureRevisionSyncToken: true });
  await mapWithConcurrency(
    sortSubscriptionRunners(group.subscriptionRunners),
    PROJECTION_STATUS_REFRESH_CONCURRENCY,
    (runner) => runner.refreshStatus(),
  );
  const status = group.getStatus();

  if (status.revisionStale || status.recoveryRequired) {
    await rebuildProjectionGroup(group, context);
    return;
  }

  await drainContextProcesses({ subscriptionRunners: group.subscriptionRunners }, context);
  context?.throwIfLeaseLost?.();
  // A rebuild refused for blocked streams leaves its generation rebuilding at a
  // current revision with no recovery requirement. Only a drain that leaves no
  // stream blocked may complete it, as in rebuildProjectionGroup.
  const token = refreshedStatus.revisionSyncToken;
  if (token != null && "generation" in token) assertNoBlockedStreams(group);
  await group.markRevisionSynced(token, context);
}

function assertNoBlockedStreams(group: ContextProjectionGroup): void {
  if (group.getStatus().blockedStreamCount > 0) {
    throw new Error(
      `Projection group '${group.targetContextName}.${group.projectionName}' cannot complete rebuild with blocked streams.`,
    );
  }
}

export async function resetProjectionGroup(
  group: ContextProjectionGroup,
  context?: ProjectionRunContext,
  expectedToken?: ProjectionGroupRevisionSyncToken,
): Promise<ProjectionGroupRevisionSyncToken | null> {
  context?.throwIfLeaseLost?.();
  // Only the native host resets a group it applies; refuse before touching anything.
  const hosted = group.subscriptionRunners.find((runner) => runner.nativeHost === true);
  if (hosted) throw new NativeHostSubscriptionError(hosted.checkpointKey);
  const resetContext = resetContextWithoutStatementTimeout(context);
  const reset = async (db?: PgQueryable): Promise<ProjectionGroupRevisionSyncToken | null> => {
    const resetGroups = db ? await resolveTruncateResetGroups(db, group) : [group];
    const revisionSyncToken = db ? await markProjectionGroupRebuilding(db, group, resetContext, expectedToken) : null;
    const truncateTogether = resetGroups.length > 1;
    if (truncateTogether) {
      await db!.query(
        `TRUNCATE TABLE ${resetGroups
          .flatMap((candidate) => candidate.ownedTables)
          .map(assertSqlIdentifier)
          .join(", ")}`,
      );
    }
    await group.reset(resetContext, { db, ownedTablesAlreadyTruncated: truncateTogether });

    for (const runner of sortSubscriptionRunners(group.subscriptionRunners)) {
      resetContext?.throwIfLeaseLost?.();
      await runner.reset(resetContext, { db });
    }
    for (const dependent of resetGroups.filter((candidate) => candidate.projectionName !== group.projectionName)) {
      // Fencing tokens are scoped to a group's lease, not comparable across groups.
      // The initiating lease still guards the entire committed reset.
      const { ownerId, fencingToken, ...dependentContext } = resetContext ?? {};
      void ownerId;
      void fencingToken;
      const dependentToken = await markProjectionGroupRebuilding(db!, dependent, dependentContext);
      await dependent.reset(dependentContext, { db, ownedTablesAlreadyTruncated: true });
      for (const runner of sortSubscriptionRunners(dependent.subscriptionRunners)) {
        await runner.reset(dependentContext, { db });
      }
      // An in-flight dependent worker may have read its old checkpoint before
      // the truncate. A durable failed generation forces its own leased reset,
      // even if that stale pass manages to re-arm a recovery marker afterward.
      await failProjectionGroupGenerationRebuild(db!, dependent, dependentToken, dependentContext);
    }
    return revisionSyncToken ?? expectedToken ?? null;
  };

  if (group.targetPool) {
    return withProjectionTransaction(group.targetPool, resetContext, reset);
  }

  return reset();
}

async function resolveTruncateResetGroups(
  db: PgQueryable,
  group: ContextProjectionGroup,
): Promise<readonly ContextProjectionGroup[]> {
  if (group.resetStrategy !== "truncate-owned-tables" || group.hasCustomReset || group.ownedTables.length === 0)
    return [group];
  const dependencies = await db.query<Readonly<{ referenced_table: string; dependent_table: string }>>(
    `SELECT confrelid::regclass::text AS referenced_table, conrelid::regclass::text AS dependent_table
     FROM pg_constraint WHERE contype = 'f'`,
  );
  const peers = group.getResetGroups?.() ?? [group];
  const selected = new Map([[group.projectionName, group]]);
  let changed = true;
  while (changed) {
    changed = false;
    const tables = new Set([...selected.values()].flatMap((candidate) => candidate.ownedTables));
    for (const { referenced_table, dependent_table } of dependencies.rows) {
      if (!tables.has(referenced_table) || tables.has(dependent_table)) continue;
      const owner = peers.find((candidate) => candidate.ownedTables.includes(dependent_table));
      if (!owner || owner.resetStrategy !== "truncate-owned-tables" || owner.hasCustomReset) {
        throw new Error(
          `Projection group '${group.targetContextName}.${group.projectionName}' cannot reset FK-dependent table '${dependent_table}': a foreign key constraint requires a default truncate-owned-tables projection group owner.`,
        );
      }
      if (!selected.has(owner.projectionName)) {
        selected.set(owner.projectionName, owner);
        changed = true;
      }
    }
  }
  return sortProjectionGroups([...selected.values()]);
}

/**
 * Syncs groups one after another. A source can append while this runs, so a group may read an event that
 * the group it depends on finished too early to see. Such a dependency wait gives every group another
 * pass. A group held twice on one event has a dependency that is not catching up, and that fails. A live
 * source can hold a group on newer events forever, so a held group is done once it has applied what its
 * sources held at its first wait; its runner applies the rest. A rebuild gets one more attempt only.
 */
async function syncProjectionGroupsInOrder(
  groups: readonly ContextProjectionGroup[],
  sync: (group: ContextProjectionGroup) => Promise<void>,
): Promise<void> {
  const targets = new Map<ContextProjectionGroup, ReadonlyMap<string, GlobalPosition>>();
  let previousHolds: ReadonlyMap<ContextProjectionGroup, string> = new Map();
  for (;;) {
    const holds = new Map<ContextProjectionGroup, string>();
    let settled = true;
    for (const group of groups) {
      try {
        await sync(group);
      } catch (error) {
        const eventId = projectionDependencyWaitEventId(error);
        if (eventId === null || previousHolds.get(group) === eventId) throw error;
        holds.set(group, eventId);
        const { revisionStale, recoveryRequired } = group.getStatus();
        const rebuilding = revisionStale || recoveryRequired === true;
        if (rebuilding && previousHolds.has(group)) throw error;
        const statuses = await Promise.all(group.subscriptionRunners.map((runner) => runner.refreshStatus()));
        const target = targets.get(group);
        if (!target) {
          targets.set(
            group,
            new Map(statuses.map((status) => [status.checkpointKey, status.sourceHeadGlobalPosition])),
          );
        }
        settled &&=
          !rebuilding &&
          target !== undefined &&
          statuses.every(
            (status) => compareGlobalPosition(status.lastGlobalPosition, target.get(status.checkpointKey)!) >= 0,
          );
      }
    }
    if (settled) return;
    previousHolds = holds;
  }
}

/**
 * Drains groups in order until a pass applies nothing. A group held by a dependency wait gets another
 * pass, because the group it waits on may have drained before the event was appended. A group held
 * twice on one event fails, whatever the other groups applied in between.
 * With a memory, a pass goes over a group that it proves has nothing to apply. `visitEveryGroup` makes
 * the first pass visit them all.
 */
async function drainProjectionGroupsInOrder(
  groups: readonly ContextProjectionGroup[],
  drain: (group: ContextProjectionGroup) => Promise<number>,
  memory?: ProjectionDrainMemory,
  visitEveryGroup = false,
): Promise<void> {
  let previousHolds: ReadonlyMap<ContextProjectionGroup, string> = new Map();
  for (let firstPass = true; ; firstPass = false) {
    let processed = 0;
    const holds = new Map<ContextProjectionGroup, string>();
    // Read once a pass: anything a pass applies causes another pass, which reads again.
    const settled = firstPass && visitEveryGroup ? undefined : await memory?.readSettledGroups(groups);
    for (const group of groups) {
      if (settled?.has(group)) continue;
      try {
        processed += await drain(group);
      } catch (error) {
        const eventId = projectionDependencyWaitEventId(error);
        if (eventId === null || previousHolds.get(group) === eventId) throw error;
        holds.set(group, eventId);
      }
    }
    if (processed === 0 && holds.size === 0) return;
    previousHolds = holds;
  }
}

export async function syncLocalProjectionGroups(
  entry: MountedContextRuntimeEntry,
  context?: ProjectionRunContext,
  runWithLease?: ProjectionGroupLeaseRunner,
): Promise<void> {
  const localNames = new Set(entry.projectionHandlerSets.map((set) => set.projectionName));
  const declaredGroups = entry.module.buildProjectionGroups?.(entry.services) ?? entry.module.projectionGroups ?? [];
  const localEntry: MountedContextRuntimeEntry = {
    ...entry,
    mountRole: "active",
    module: {
      ...entry.module,
      eventSubscriptions: [],
      eventReactions: [],
      buildSubscriptions: () => [],
      buildProjectionGroups: () => declaredGroups.filter((group) => localNames.has(group.projectionName)),
    },
  };
  const runners = resolveModuleSubscriptions([localEntry]);
  await syncProjectionGroupsInOrder(resolveModuleProjectionGroups([localEntry], runners), (group) =>
    runWithLease
      ? runWithLease(group, context?.signal, (leaseContext) => syncProjectionGroup(group, leaseContext))
      : syncProjectionGroup(group, context),
  );
}

export async function rebuildProjectionGroup(
  group: ContextProjectionGroup,
  context?: ProjectionRunContext,
): Promise<void> {
  const useGenerationRebuild = group.resetStrategy === "generation-cutover";
  let revisionSyncToken: ProjectionGroupRevisionSyncToken | null = null;

  try {
    if (useGenerationRebuild) {
      revisionSyncToken = (await group.startGenerationRebuild?.(context)) ?? null;
      if (revisionSyncToken === null) {
        throw new Error(
          `Projection group '${group.targetContextName}.${group.projectionName}' is missing generation rebuild support.`,
        );
      }
    }

    revisionSyncToken = await resetProjectionGroup(group, context, revisionSyncToken ?? undefined);
    await drainContextProcesses({ subscriptionRunners: group.subscriptionRunners }, context);
    context?.throwIfLeaseLost?.();
    assertNoBlockedStreams(group);

    if (useGenerationRebuild) {
      if (!group.completeGenerationRebuild) {
        throw new Error(
          `Projection group '${group.targetContextName}.${group.projectionName}' is missing generation completion support.`,
        );
      }
      await group.completeGenerationRebuild(revisionSyncToken!, context);
    } else {
      await group.markRevisionSynced(revisionSyncToken, context);
    }
  } catch (error) {
    if (useGenerationRebuild && revisionSyncToken !== null) {
      await group.failGenerationRebuild?.(revisionSyncToken, context);
    }
    throw error;
  }
}

export async function syncContextProjectionGroups(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    projectionGroups: readonly ContextProjectionGroup[];
    subscriptionRunners?: readonly ContextSubscriptionRunner[];
  }>,
  contextName: string,
  options: Readonly<{
    requiredOnly?: boolean;
    context?: ProjectionRunContext;
    runWithLease?: ProjectionGroupLeaseRunner;
  }> = {},
): Promise<void> {
  const targetContext = runtime.mountedContexts.find((entry) => entry.contextName === contextName);
  if (!targetContext) {
    throw new Error(`Runtime is missing mounted context '${contextName}'.`);
  }

  const groups = sortProjectionGroups(
    runtime.projectionGroups.filter(
      (group) => group.targetContextName === contextName && (!options.requiredOnly || group.requiredDuringBootstrap),
    ),
  );

  if (groups.length === 0) {
    const allContextGroups = sortProjectionGroups(
      runtime.projectionGroups.filter((group) => group.targetContextName === contextName),
    );
    if (options.runWithLease && allContextGroups.length === 0) {
      const ungroupedRunners =
        runtime.subscriptionRunners?.filter((runner) => runner.targetContextName === contextName) ?? [];
      if (ungroupedRunners.length > 0) {
        throw new Error(`Runtime has ungrouped subscriptions for '${contextName}'; refusing an unleased seed drain.`);
      }
    }
    await drainProjectionGroupsInOrder(allContextGroups, (group) =>
      drainProjectionGroup(group, options.context, options.runWithLease),
    );
    return;
  }

  const { context, runWithLease } = options;
  await syncProjectionGroupsInOrder(groups, (group) =>
    runWithLease
      ? runWithLease(group, context?.signal, (leaseContext) => syncProjectionGroup(group, leaseContext))
      : syncProjectionGroup(group, context),
  );
}

/**
 * Drain every declared projection group, optionally fencing each group. A caller that drains one runtime
 * repeatedly may pass one memory to every call. A drain that settles idle checkpoints visits every group
 * once, because an earlier drain may have left one behind its source head. That visit saves the checkpoint
 * at the head, so a later pass goes over the group until its source grows again.
 */
export async function drainProjectionGroups(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
    subscriptionRunners?: readonly ContextSubscriptionRunner[];
  }>,
  context?: ProjectionRunContext,
  runWithLease?: ProjectionGroupLeaseRunner,
  memory?: ProjectionDrainMemory,
): Promise<void> {
  if (runWithLease && runtime.subscriptionRunners) {
    const groupedRunnerKeys = new Set(
      runtime.projectionGroups.flatMap((group) => group.subscriptionRunners.map((runner) => runner.checkpointKey)),
    );
    const ungroupedRunners = runtime.subscriptionRunners.filter(
      (runner) => !groupedRunnerKeys.has(runner.checkpointKey),
    );
    if (ungroupedRunners.length > 0) {
      throw new Error("Runtime has ungrouped subscriptions; refusing an unleased seed drain.");
    }
  }
  await drainProjectionGroupsInOrder(
    sortProjectionGroups(runtime.projectionGroups),
    (group) => drainProjectionGroup(group, context, runWithLease, memory),
    memory,
    context?.settleIdleCheckpoints === true,
  );
}

function drainProjectionGroup(
  group: ContextProjectionGroup,
  context: ProjectionRunContext | undefined,
  runWithLease: ProjectionGroupLeaseRunner | undefined,
  memory?: ProjectionDrainMemory,
): Promise<number> {
  const { subscriptionRunners } = group;
  const drain = async (runContext: ProjectionRunContext | undefined) => {
    const processed = await drainContextProcesses({ subscriptionRunners }, runContext);
    await memory?.recordSettled(group);
    return processed;
  };
  return runWithLease
    ? runWithLease(group, context?.signal, (leaseContext) => drain(mergeProjectionRunContexts(context, leaseContext)))
    : drain(context);
}

function mergeProjectionRunContexts(
  outer: ProjectionRunContext | undefined,
  leased: ProjectionRunContext,
): ProjectionRunContext {
  return {
    ...outer,
    ...leased,
    settleIdleCheckpoints: outer?.settleIdleCheckpoints,
  };
}

export function getProjectionGroup(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
  }>,
  contextName: string,
  projectionName: string,
): ContextProjectionGroup {
  const group = runtime.projectionGroups.find(
    (candidate) => candidate.targetContextName === contextName && candidate.projectionName === projectionName,
  );

  if (!group) {
    throw new Error(`Runtime is missing projection group '${projectionName}' for context '${contextName}'.`);
  }

  return group;
}

export async function rebuildContextProjectionGroup(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
  }>,
  contextName: string,
  projectionName: string,
  context?: ProjectionRunContext,
): Promise<void> {
  await rebuildProjectionGroup(getProjectionGroup(runtime, contextName, projectionName), context);
}

export function listProjectionGroupStatuses(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
  }>,
  options: Readonly<{
    contextName?: string;
    requiredOnly?: boolean;
  }> = {},
): readonly ContextProjectionGroupStatus[] {
  return sortProjectionGroups(
    runtime.projectionGroups.filter(
      (group) =>
        (!options.contextName || group.targetContextName === options.contextName) &&
        (!options.requiredOnly || group.requiredDuringBootstrap),
    ),
  ).map((group) => group.getStatus());
}

export async function refreshProjectionGroupStatuses(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
  }>,
  options: Readonly<{
    contextName?: string;
    requiredOnly?: boolean;
  }> = {},
): Promise<readonly ContextProjectionGroupStatus[]> {
  const groups = sortProjectionGroups(
    runtime.projectionGroups.filter(
      (group) =>
        (!options.contextName || group.targetContextName === options.contextName) &&
        (!options.requiredOnly || group.requiredDuringBootstrap),
    ),
  );

  await mapWithConcurrency(groups, PROJECTION_STATUS_REFRESH_CONCURRENCY, async (group) => {
    await group.refreshStatus();

    await mapWithConcurrency(
      sortSubscriptionRunners(group.subscriptionRunners),
      PROJECTION_STATUS_REFRESH_CONCURRENCY,
      (runner) => runner.refreshStatus(),
    );
  });

  return groups.map((group) => group.getStatus());
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex] as T);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));

  return results;
}

export function summarizeProjectionReplayStatuses(
  statuses: readonly ContextProjectionGroupStatus[],
): ProjectionReplaySummary {
  const contexts = [...new Set(statuses.map((status) => status.targetContextName))]
    .sort((left, right) => left.localeCompare(right))
    .map((contextName) => {
      const contextStatuses = statuses.filter((status) => status.targetContextName === contextName);

      return {
        contextName,
        totalGroups: contextStatuses.length,
        requiredGroups: contextStatuses.filter((status) => status.requiredDuringBootstrap).length,
        initializedGroups: contextStatuses.filter((status) => status.initialized).length,
        caughtUpGroups: contextStatuses.filter((status) => status.caughtUp).length,
        behindGroups: contextStatuses.filter((status) => !status.caughtUp).length,
        staleGroups: contextStatuses.filter((status) => status.revisionStale).length,
        runningGroups: contextStatuses.filter((status) => status.state === "running").length,
        errorGroups: contextStatuses.filter((status) => status.state === "error").length,
        outstandingEventCount: sumDecimalCounts(contextStatuses.map((status) => status.outstandingEventCount)),
      } satisfies ProjectionReplayContextSummary;
    });

  const totalGroups = statuses.length;
  const requiredGroups = statuses.filter((status) => status.requiredDuringBootstrap).length;
  const initializedGroups = statuses.filter((status) => status.initialized).length;
  const caughtUpGroups = statuses.filter((status) => status.caughtUp).length;
  const behindGroups = statuses.filter((status) => !status.caughtUp).length;
  const staleGroups = statuses.filter((status) => status.revisionStale).length;
  const runningGroups = statuses.filter((status) => status.state === "running").length;
  const errorGroups = statuses.filter((status) => status.state === "error").length;
  const outstandingEventCount = sumDecimalCounts(statuses.map((status) => status.outstandingEventCount));
  const requiredStatuses = statuses.filter((status) => status.requiredDuringBootstrap);
  const status = requiredStatuses.some((entry) => !entry.caughtUp || entry.revisionStale || entry.state === "error")
    ? "degraded"
    : "ok";

  return {
    status,
    totalGroups,
    requiredGroups,
    initializedGroups,
    caughtUpGroups,
    behindGroups,
    staleGroups,
    runningGroups,
    errorGroups,
    outstandingEventCount,
    contexts,
  };
}

export function getProjectionReplaySummary(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
  }>,
  options: Readonly<{
    contextName?: string;
    requiredOnly?: boolean;
  }> = {},
): ProjectionReplaySummary {
  return summarizeProjectionReplayStatuses(listProjectionGroupStatuses(runtime, options));
}

export async function refreshProjectionReplaySummary(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
  }>,
  options: Readonly<{
    contextName?: string;
    requiredOnly?: boolean;
  }> = {},
): Promise<ProjectionReplaySummary> {
  return summarizeProjectionReplayStatuses(await refreshProjectionGroupStatuses(runtime, options));
}

export async function rebuildAllContextProjectionGroups(
  runtime: Readonly<{
    projectionGroups: readonly ContextProjectionGroup[];
  }>,
  contextName: string,
  options: Readonly<{
    requiredOnly?: boolean;
  }> = {},
  context?: ProjectionRunContext,
): Promise<void> {
  const groups = sortProjectionGroups(
    runtime.projectionGroups.filter(
      (group) => group.targetContextName === contextName && (!options.requiredOnly || group.requiredDuringBootstrap),
    ),
  );

  if (groups.length === 0) {
    throw new Error(`Runtime is missing projection groups for context '${contextName}'.`);
  }

  for (const group of groups) {
    context?.throwIfLeaseLost?.();
    await rebuildProjectionGroup(group, context);
  }
}

export async function cleanupRuntimeProjectionGenerations(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    projectionGroups?: readonly Pick<ContextProjectionGroup, "targetContextName">[];
  }>,
): Promise<number> {
  const targetPools = runtime.projectionGroups
    ? uniqueProjectionGroupTargetPools(runtime.mountedContexts, runtime.projectionGroups)
    : uniqueMountedContextPools(runtime.mountedContexts);
  let cleaned = 0;

  for (const pool of targetPools) {
    cleaned += await cleanupExpiredProjectionGroupGenerationRetention(pool);
  }

  return cleaned;
}

function uniqueMountedContextPools(
  mountedContexts: readonly Pick<MountedContextRuntimeEntry, "pool">[],
): readonly PgTransactionalPool[] {
  return [...new Set(mountedContexts.map((entry) => entry.pool))];
}

function uniqueProjectionGroupTargetPools(
  mountedContexts: readonly Pick<MountedContextRuntimeEntry, "contextName" | "pool">[],
  projectionGroups: readonly Pick<ContextProjectionGroup, "targetContextName">[],
): readonly PgTransactionalPool[] {
  const poolsByContextName = new Map(mountedContexts.map((entry) => [entry.contextName, entry.pool]));
  return [
    ...new Set(
      projectionGroups
        .map((group) => poolsByContextName.get(group.targetContextName))
        .filter((pool): pool is PgTransactionalPool => Boolean(pool)),
    ),
  ];
}
