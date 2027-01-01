import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  providerConcurrencyAvailable,
  ScopeSyncBatchOverlapError,
  scopeSyncBatchStatusFromUnits,
  type ScopeSyncBatchBudget,
  type ScopeSyncBatchPlannedScope,
  type ScopeSyncBatchPreview,
  type ScopeSyncBatchSelection,
  type ScopeSyncBatchStatus,
  type ScopeSyncBatchUnitState,
} from "../domain/batch";
import { isBatchImportRefusal } from "../domain/import-credits";
import type { ClaimedScopeSyncBatchUnit, ScopeSyncBatchWorkerRepository } from "../api/worker";

export type ScopeSyncBatchUnitSnapshot = Readonly<{
  scopeRecordId: string;
  state: ScopeSyncBatchUnitState;
  syncRunId: string | null;
  providerKeys: readonly string[];
  attemptCount: number;
  errorMessage: string | null;
  updatedAt: string;
  /** Provider units the scope's sync run covered, once it has one. */
  providerUnitCount: number;
  /** Of those, the units already imported, so their provider was not asked. */
  skippedProviderUnitCount: number;
}>;

export type ScopeSyncBatchSnapshot = Readonly<{
  batchId: string;
  selection: ScopeSyncBatchSelection;
  budget: ScopeSyncBatchBudget;
  planFingerprint: string;
  preview: ScopeSyncBatchPreview;
  status: ScopeSyncBatchStatus;
  fastNoOp: boolean;
  circuitOpenProviders: readonly string[];
  counts: Readonly<Record<ScopeSyncBatchUnitState, number>>;
  units: readonly ScopeSyncBatchUnitSnapshot[];
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}>;

type BatchRow = Readonly<{
  batch_id: string;
  selection: unknown;
  budget: unknown;
  plan_fingerprint: string;
  preview: unknown;
  status: ScopeSyncBatchStatus;
  event_context: unknown;
  fast_no_op: boolean;
  created_at: string | Date;
  updated_at: string | Date;
  completed_at: string | Date | null;
}>;

type UnitRow = Readonly<{
  batch_id: string;
  scope_record_id: string;
  ordinal: number;
  plan: unknown;
  provider_keys: readonly string[];
  state: ScopeSyncBatchUnitState;
  sync_run_id: string | null;
  attempt_count: number;
  error_message: string | null;
  updated_at: string | Date;
  budget?: unknown;
  event_context?: unknown;
  /** The batch's own time stands for the operator's choice, so every attempt of the batch shares it. */
  import_again_since?: string | Date | null;
  provider_unit_count?: number | null;
  skipped_provider_unit_count?: number | null;
}>;

/**
 * Every Scrydex import that has not ended, and the batch that started it, as its run says. For a run stored before runs
 * said so, it is the batch linked to it, else the last batch with the set that was there before the run.
 */
const activePaidImportsSql = `SELECT job.job_id, batch.batch_id, batch.scope_record_id,
                job.payload->'scope'->>'ingestionUnitKey' AS unit_key
         FROM catalog_source_observation_integration_durable_jobs job
         JOIN catalog_source_observation_integration_durable_jobs run
           ON run.job_id = job.payload->>'syncRunId' AND run.job_kind = 'catalog-sync-scope'
         CROSS JOIN LATERAL (
           SELECT unit.batch_id, unit.scope_record_id
           FROM catalog_scope_sync_batch_units unit
           JOIN catalog_scope_sync_batches starter ON starter.batch_id = unit.batch_id
           WHERE unit.scope_record_id = run.payload->'scope'->'reference'->>'scopeRecordId'
             AND CASE WHEN run.payload ? 'batchId' THEN unit.batch_id = run.payload->>'batchId'
                      ELSE starter.created_at <= run.created_at END
             AND unit.plan->'participationPreview'->'units' @> jsonb_build_array(
                   jsonb_build_object('unitKey', job.payload->'scope'->'ingestionUnitKey', 'selected', true))
           ORDER BY (unit.sync_run_id = run.job_id) IS TRUE DESC, starter.created_at DESC
           LIMIT 1
         ) AS batch
         WHERE job.job_kind = 'import'
           AND job.status IN ('queued', 'running')
           AND lower(btrim(job.payload->'scope'->>'provider')) = 'scrydex'`;

export function createScopeSyncBatchStore(db: PgQueryable) {
  async function create(input: {
    batchId: string;
    preview: ScopeSyncBatchPreview;
    plans: readonly ScopeSyncBatchPlannedScope[];
    context: EventStoreContext;
  }): Promise<ScopeSyncBatchSnapshot> {
    await db.query(
      `INSERT INTO catalog_scope_sync_batches (
         batch_id, selection, budget, plan_fingerprint, preview, status, event_context
       ) VALUES ($1, $2::jsonb, $3::jsonb, $4, $5::jsonb, 'queued', $6::jsonb)`,
      [
        input.batchId,
        JSON.stringify(input.preview.selection),
        JSON.stringify(input.preview.budget),
        input.preview.planFingerprint,
        JSON.stringify(input.preview),
        JSON.stringify(input.context),
      ],
    );
    if (input.plans.length > 0) {
      await db.query(
        `INSERT INTO catalog_scope_sync_batch_units (
           batch_id, scope_record_id, ordinal, plan, provider_keys
         )
         SELECT $1,
                unit->>'scopeRecordId',
                (unit->>'ordinal')::integer,
                unit->'plan',
                ARRAY(SELECT jsonb_array_elements_text(unit->'providerKeys'))
         FROM jsonb_array_elements($2::jsonb) AS unit`,
        [
          input.batchId,
          JSON.stringify(
            input.plans.map((plan, ordinal) => ({
              scopeRecordId: plan.scopeRecordId,
              ordinal,
              plan,
              providerKeys: plan.providerKeys,
            })),
          ),
        ],
      );
    }
    return requireBatch(input.batchId);
  }

  async function get(batchId: string, context: EventStoreContext): Promise<ScopeSyncBatchSnapshot | null> {
    const result = await db.query<BatchRow>(
      `SELECT *
       FROM catalog_scope_sync_batches
       WHERE batch_id = $1
         AND event_context->'audit'->>'forAccountId' = $2
         AND event_context->'audit'->>'performedByUserId' = $3`,
      [batchId, context.audit.forAccountId, context.audit.performedByUserId],
    );
    const row = result.rows[0];
    return row ? hydrateBatch(row) : null;
  }

  async function findCompletedByFingerprint(
    fingerprint: string,
    context: EventStoreContext,
  ): Promise<ScopeSyncBatchSnapshot | null> {
    const result = await db.query<BatchRow>(
      `SELECT *
       FROM catalog_scope_sync_batches
       WHERE plan_fingerprint = $1
         AND status = 'completed'
         AND event_context->'audit'->>'forAccountId' = $2
         AND event_context->'audit'->>'performedByUserId' = $3
       ORDER BY completed_at DESC
       LIMIT 1`,
      [fingerprint, context.audit.forAccountId, context.audit.performedByUserId],
    );
    const row = result.rows[0];
    return row ? hydrateBatch({ ...row, fast_no_op: true }) : null;
  }

  /** Serializes, until commit, the confirms that import the same plan again for one account. */
  async function lockImportingAgain(planFingerprint: string, context: EventStoreContext): Promise<void> {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `catalog-import-again:${context.audit.forAccountId}:${planFingerprint}`,
    ]);
  }

  // One preview to import sets again starts at most one batch. Its answer is the batch it started, or one of the same
  // plan that was under way when the preview was made: that batch already asked the providers for this operator.
  async function findImportingAgain(input: {
    planFingerprint: string;
    previewedAt: string;
    context: EventStoreContext;
  }): Promise<ScopeSyncBatchSnapshot | null> {
    const result = await db.query<BatchRow>(
      `SELECT *
       FROM catalog_scope_sync_batches
       WHERE plan_fingerprint = $1
         AND preview->>'importAgain' = 'true'
         AND event_context->'audit'->>'forAccountId' = $2
         AND event_context->'audit'->>'performedByUserId' = $3
         AND (preview->>'confirmedPreviewAt' = $4::text
              OR status IN ('queued', 'running')
              OR completed_at >= $4::text::timestamptz)
       ORDER BY (preview->>'confirmedPreviewAt' = $4::text) DESC NULLS LAST, created_at DESC
       LIMIT 1`,
      [
        input.planFingerprint,
        input.context.audit.forAccountId,
        input.context.audit.performedByUserId,
        input.previewedAt,
      ],
    );
    const row = result.rows[0];
    return row ? hydrateBatch(row) : null;
  }

  /** The batch of the same plan that this operator already confirmed and that has not ended. */
  async function findUnderWay(
    planFingerprint: string,
    context: EventStoreContext,
  ): Promise<ScopeSyncBatchSnapshot | null> {
    const result = await db.query<BatchRow>(
      `SELECT *
       FROM catalog_scope_sync_batches
       WHERE plan_fingerprint = $1
         AND status IN ('queued', 'running')
         AND event_context->'audit'->>'forAccountId' = $2
         AND event_context->'audit'->>'performedByUserId' = $3
       ORDER BY created_at, batch_id
       LIMIT 1`,
      [planFingerprint, context.audit.forAccountId, context.audit.performedByUserId],
    );
    const row = result.rows[0];
    return row ? hydrateBatch(row) : null;
  }

  /**
   * Another batch, of any operator, that holds a paid unit of a set this one still has to import: it has not ended, or
   * an import it started has not.
   */
  async function findPaidOverlap(batchId: string, scopeRecordId?: string): Promise<string | null> {
    const result = await db.query<{ batch_id: string }>(
      `WITH own AS (
         SELECT unit.scope_record_id, paid->>'unitKey' AS unit_key
         FROM catalog_scope_sync_batch_units unit
         CROSS JOIN LATERAL jsonb_array_elements(unit.plan->'participationPreview'->'units') AS paid
         WHERE unit.batch_id = $1
           AND unit.state = 'queued'
           AND ($2::text IS NULL OR unit.scope_record_id = $2)
           AND paid->'selected' = 'true'::jsonb
           AND lower(paid->>'providerKey') = 'scrydex'
       ), import AS MATERIALIZED (${activePaidImportsSql})
       SELECT holder.batch_id
       FROM own
       JOIN catalog_scope_sync_batch_units other
         ON other.scope_record_id = own.scope_record_id
        AND other.batch_id <> $1
        AND other.plan->'participationPreview'->'units'
            @> jsonb_build_array(jsonb_build_object('unitKey', own.unit_key, 'selected', true))
       JOIN catalog_scope_sync_batches holder ON holder.batch_id = other.batch_id
       WHERE holder.status IN ('queued', 'running')
          OR EXISTS (
            SELECT FROM import
            WHERE import.batch_id = holder.batch_id
              AND import.scope_record_id = own.scope_record_id
              AND import.unit_key = own.unit_key
          )
       ORDER BY holder.created_at, holder.batch_id
       LIMIT 1`,
      [batchId, scopeRecordId ?? null],
    );
    return result.rows[0]?.batch_id ?? null;
  }

  /** The paid imports a batch started that have not ended, also one that it does not know of yet. */
  async function listActivePaidImports(batchId: string): Promise<readonly string[]> {
    const result = await db.query<{ job_id: string }>(
      `SELECT job_id FROM (${activePaidImportsSql}) AS import WHERE batch_id = $1`,
      [batchId],
    );
    return result.rows.map((row) => row.job_id);
  }

  /** Whether a paid import belongs to a batch that was cancelled. It may be one that the cancel could not reach. */
  async function isPaidImportCancelled(jobId: string): Promise<boolean> {
    const result = await db.query(
      `SELECT 1 FROM (${activePaidImportsSql}) AS import
       JOIN catalog_scope_sync_batches batch ON batch.batch_id = import.batch_id
       WHERE import.job_id = $1 AND batch.status = 'cancelled'`,
      [jobId],
    );
    return result.rows.length > 0;
  }

  /**
   * A set is not started again while an import that was asked for it still runs: the new one could be paid for as well.
   * Of a cancelled batch no set is, because its imports stop on finding it cancelled.
   */
  async function refuseWhileImporting(batch: ScopeSyncBatchSnapshot, scopeRecordId?: string): Promise<void> {
    const active = await db.query(
      `SELECT 1 FROM (${activePaidImportsSql}) AS import
       WHERE batch_id = $1 AND ($2::text IS NULL OR scope_record_id = $2)
       LIMIT 1`,
      [batch.batchId, batch.status === "cancelled" ? null : scopeRecordId],
    );
    if (active.rows.length > 0) throw new ScopeSyncBatchOverlapError(batch.batchId);
  }

  /** Whoever changes what a batch stands at takes turns, and sees what the one before it stored. */
  async function lockBatch(batchId: string): Promise<void> {
    await db.query("SELECT 1 FROM catalog_scope_sync_batches WHERE batch_id = $1 FOR UPDATE", [batchId]);
  }

  async function listUnits(batchId: string): Promise<readonly ScopeSyncBatchUnitSnapshot[]> {
    const result = await db.query<UnitRow>(
      `SELECT u.*,
              jsonb_array_length(run.result->'childJobs') AS provider_unit_count,
              jsonb_array_length(jsonb_path_query_array(
                run.result, '$.childJobs[*] ? (@.syncRunLinkState == "reused-settled-child-job")'
              )) AS skipped_provider_unit_count
       FROM catalog_scope_sync_batch_units u
       LEFT JOIN catalog_source_observation_integration_durable_jobs run
         ON run.job_id = u.sync_run_id AND run.job_kind = 'catalog-sync-scope'
       WHERE u.batch_id = $1
       ORDER BY u.ordinal ASC`,
      [batchId],
    );
    return result.rows.map(unitSnapshot);
  }

  async function hydrateBatch(row: BatchRow): Promise<ScopeSyncBatchSnapshot> {
    const units = await listUnits(row.batch_id);
    return {
      batchId: row.batch_id,
      selection: parseJson<ScopeSyncBatchSelection>(row.selection),
      budget: parseJson<ScopeSyncBatchBudget>(row.budget),
      planFingerprint: row.plan_fingerprint,
      preview: parseJson<ScopeSyncBatchPreview>(row.preview),
      status: row.status,
      fastNoOp: row.fast_no_op,
      circuitOpenProviders: circuitOpenProviders(
        units,
        parseJson<ScopeSyncBatchBudget>(row.budget).providerFailureThreshold,
      ),
      counts: countUnitStates(units),
      units,
      createdAt: timestamp(row.created_at),
      updatedAt: timestamp(row.updated_at),
      completedAt: row.completed_at ? timestamp(row.completed_at) : null,
    };
  }

  async function requireBatch(batchId: string): Promise<ScopeSyncBatchSnapshot> {
    const result = await db.query<BatchRow>(`SELECT * FROM catalog_scope_sync_batches WHERE batch_id = $1`, [batchId]);
    const row = result.rows[0];
    if (!row) throw new Error("Scope Sync Batch was not found after persistence.");
    return hydrateBatch(row);
  }

  async function claimNext(input: {
    claimOwnerId: string;
    claimTtlMs: number;
  }): Promise<ClaimedScopeSyncBatchUnit | null> {
    const candidates = await db.query<UnitRow>(
      `SELECT u.*, b.budget, b.event_context,
              CASE WHEN b.preview->>'importAgain' = 'true' THEN b.created_at END AS import_again_since
       FROM catalog_scope_sync_batch_units u
       JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
       WHERE u.state = 'queued'
         AND b.status IN ('queued', 'running')
         AND (u.claimed_until IS NULL OR u.claimed_until < now())
       ORDER BY b.created_at ASC, u.ordinal ASC
       LIMIT 100`,
    );
    const activeResult = await db.query<{ provider_key: string; active_count: number | string }>(
      `SELECT provider_key, count(*) AS active_count
       FROM catalog_scope_sync_batch_units u
       JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
       CROSS JOIN LATERAL unnest(u.provider_keys) AS provider_key
       WHERE u.state = 'running'
         AND b.status IN ('queued', 'running')
       GROUP BY provider_key`,
    );
    const activeByProvider = Object.fromEntries(
      activeResult.rows.map((row) => [row.provider_key, Number(row.active_count)]),
    );

    for (const candidate of candidates.rows) {
      const budget = parseJson<ScopeSyncBatchBudget>(candidate.budget);
      if (!providerConcurrencyAvailable({ providerKeys: candidate.provider_keys, activeByProvider, budget })) continue;
      const failed = await db.query<{ provider_keys: readonly string[]; error_message: string | null }>(
        `SELECT provider_keys, error_message
         FROM catalog_scope_sync_batch_units
         WHERE batch_id = $1 AND state = 'failed'`,
        [candidate.batch_id],
      );
      const failures = failed.rows.map((row) => ({
        state: "failed" as const,
        providerKeys: row.provider_keys,
        errorMessage: row.error_message,
      }));
      if (circuitOpenProviders(failures, budget.providerFailureThreshold).length > 0) continue;
      const claimed = await db.query<UnitRow>(
        `UPDATE catalog_scope_sync_batch_units
         SET state = 'running',
             claim_owner_id = $3,
             claimed_until = now() + ($4::integer * interval '1 millisecond'),
             attempt_count = attempt_count + 1,
             updated_at = now()
         WHERE batch_id = $1 AND scope_record_id = $2 AND state = 'queued'
           AND (claimed_until IS NULL OR claimed_until < now())
         RETURNING *`,
        [candidate.batch_id, candidate.scope_record_id, input.claimOwnerId, input.claimTtlMs],
      );
      const row = claimed.rows[0];
      if (row) {
        await markBatchRunning(row.batch_id);
        return claimedUnit({
          ...row,
          budget: candidate.budget,
          event_context: candidate.event_context,
          import_again_since: candidate.import_again_since,
        });
      }
    }
    const running = await claimCandidate(db, input, "running");
    return running ? claimedUnit(running) : null;
  }

  async function recordRunning(input: { claim: ClaimedScopeSyncBatchUnit; syncRunId: string }): Promise<void> {
    await db.query(
      `UPDATE catalog_scope_sync_batch_units
       SET sync_run_id = $3, claim_owner_id = NULL, claimed_until = NULL, updated_at = now()
       WHERE batch_id = $1 AND scope_record_id = $2 AND state = 'running'
         AND attempt_count = coalesce($4::integer, attempt_count)
         AND coalesce(sync_run_id, $3) = $3`,
      [input.claim.batchId, input.claim.scopeRecordId, input.syncRunId, input.claim.attemptCount ?? null],
    );
  }

  async function recordTerminal(input: {
    claim: ClaimedScopeSyncBatchUnit;
    state: "completed" | "failed";
    errorMessage: string | null;
  }): Promise<void> {
    await lockBatch(input.claim.batchId);
    const ended = await db.query(
      `UPDATE catalog_scope_sync_batch_units
       SET state = $3, error_message = $4, claim_owner_id = NULL, claimed_until = NULL,
           completed_at = now(), updated_at = now()
       WHERE batch_id = $1 AND scope_record_id = $2 AND state = 'running'
         AND attempt_count = coalesce($5::integer, attempt_count)
         AND (sync_run_id IS NULL OR sync_run_id = $6)
       RETURNING scope_record_id`,
      [
        input.claim.batchId,
        input.claim.scopeRecordId,
        input.state,
        input.errorMessage,
        input.claim.attemptCount ?? null,
        input.claim.syncRunId,
      ],
    );
    // A set that was cancelled, started again or linked to another run meanwhile is no longer this claim's to end.
    if (ended.rows.length > 0) await refreshBatchStatus(input.claim.batchId);
  }

  async function cancel(batchId: string, context: EventStoreContext): Promise<ScopeSyncBatchSnapshot | null> {
    await lockBatch(batchId);
    const batch = await get(batchId, context);
    if (!batch) return null;
    if (batch.status !== "queued" && batch.status !== "running") return batch;
    await db.query(
      `UPDATE catalog_scope_sync_batch_units
       SET state = 'cancelled', claim_owner_id = NULL, claimed_until = NULL, updated_at = now(), completed_at = now()
       WHERE batch_id = $1 AND state IN ('queued', 'running')`,
      [batchId],
    );
    await db.query(
      `UPDATE catalog_scope_sync_batches
       SET status = 'cancelled', updated_at = now(), completed_at = now()
       WHERE batch_id = $1`,
      [batchId],
    );
    return requireBatch(batchId);
  }

  async function resume(batchId: string, context: EventStoreContext): Promise<ScopeSyncBatchSnapshot | null> {
    await lockBatch(batchId);
    const batch = await get(batchId, context);
    if (!batch) return null;
    if (batch.status !== "cancelled") return batch;
    await refuseWhileImporting(batch);
    await db.query(
      `UPDATE catalog_scope_sync_batch_units
       SET state = 'queued', sync_run_id = NULL, error_message = NULL, completed_at = NULL, updated_at = now()
       WHERE batch_id = $1 AND state = 'cancelled'`,
      [batchId],
    );
    await db.query(
      `UPDATE catalog_scope_sync_batches
       SET status = 'queued', completed_at = NULL, updated_at = now()
       WHERE batch_id = $1`,
      [batchId],
    );
    return requireBatch(batchId);
  }

  async function retryUnit(
    batchId: string,
    scopeRecordId: string,
    context: EventStoreContext,
  ): Promise<ScopeSyncBatchSnapshot | null> {
    await lockBatch(batchId);
    const batch = await get(batchId, context);
    if (!batch) return null;
    const state = batch.units.find((unit) => unit.scopeRecordId === scopeRecordId)?.state;
    if (state !== "failed" && state !== "cancelled") return batch;
    await refuseWhileImporting(batch, scopeRecordId);
    await db.query(
      `UPDATE catalog_scope_sync_batch_units
       SET state = 'queued', sync_run_id = NULL, error_message = NULL, completed_at = NULL, updated_at = now()
       WHERE batch_id = $1 AND scope_record_id = $2`,
      [batchId, scopeRecordId],
    );
    await db.query(
      `UPDATE catalog_scope_sync_batches SET status = 'queued', completed_at = NULL, updated_at = now() WHERE batch_id = $1`,
      [batchId],
    );
    return requireBatch(batchId);
  }

  async function markBatchRunning(batchId: string): Promise<void> {
    await db.query(
      `UPDATE catalog_scope_sync_batches SET status = 'running', updated_at = now() WHERE batch_id = $1 AND status = 'queued'`,
      [batchId],
    );
  }

  async function refreshBatchStatus(batchId: string): Promise<void> {
    const result = await db.query<{ state: ScopeSyncBatchUnitState }>(
      `SELECT state FROM catalog_scope_sync_batch_units WHERE batch_id = $1`,
      [batchId],
    );
    const status = scopeSyncBatchStatusFromUnits(result.rows.map((row) => row.state));
    const terminal = status === "completed" || status === "partial" || status === "failed" || status === "cancelled";
    await db.query(
      `UPDATE catalog_scope_sync_batches
       SET status = $2, updated_at = now(), completed_at = CASE WHEN $3 THEN now() ELSE NULL END
       WHERE batch_id = $1`,
      [batchId, status, terminal],
    );
  }

  const repository: ScopeSyncBatchWorkerRepository = { claimNext, recordRunning, recordTerminal };
  return {
    create,
    get,
    findCompletedByFingerprint,
    lockImportingAgain,
    findImportingAgain,
    findUnderWay,
    findPaidOverlap,
    listActivePaidImports,
    isPaidImportCancelled,
    listUnits,
    cancel,
    resume,
    retryUnit,
    repository,
  };
}

async function claimCandidate(
  db: PgQueryable,
  input: { claimOwnerId: string; claimTtlMs: number },
  state: "running",
): Promise<UnitRow | null> {
  const result = await db.query<UnitRow>(
    `WITH candidate AS (
       SELECT u.batch_id, u.scope_record_id
       FROM catalog_scope_sync_batch_units u
       JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
       WHERE u.state = $1 AND b.status IN ('queued', 'running')
         AND (u.claimed_until IS NULL OR u.claimed_until < now())
       ORDER BY u.updated_at ASC, b.created_at ASC, u.ordinal ASC
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     UPDATE catalog_scope_sync_batch_units u
     SET claim_owner_id = $2,
         claimed_until = now() + ($3::integer * interval '1 millisecond'),
         updated_at = now()
     FROM candidate, catalog_scope_sync_batches b
     WHERE u.batch_id = candidate.batch_id AND u.scope_record_id = candidate.scope_record_id
       AND b.batch_id = u.batch_id
     RETURNING u.*, b.budget, b.event_context,
       CASE WHEN b.preview->>'importAgain' = 'true' THEN b.created_at END AS import_again_since`,
    [state, input.claimOwnerId, input.claimTtlMs],
  );
  return result.rows[0] ?? null;
}

function claimedUnit(row: UnitRow): ClaimedScopeSyncBatchUnit {
  return {
    batchId: row.batch_id,
    scopeRecordId: row.scope_record_id,
    state: row.state === "queued" ? "queued" : "running",
    plan: parseJson<ScopeSyncBatchPlannedScope>(row.plan),
    syncRunId: row.sync_run_id,
    budget: parseJson<ScopeSyncBatchBudget>(row.budget),
    context: parseJson<EventStoreContext>(row.event_context),
    attemptCount: Number(row.attempt_count),
    ...(row.import_again_since ? { importAgainSince: timestamp(row.import_again_since) } : {}),
  };
}

function unitSnapshot(row: UnitRow): ScopeSyncBatchUnitSnapshot {
  return {
    scopeRecordId: row.scope_record_id,
    state: row.state,
    syncRunId: row.sync_run_id,
    providerKeys: row.provider_keys,
    attemptCount: Number(row.attempt_count),
    errorMessage: row.error_message,
    updatedAt: timestamp(row.updated_at),
    providerUnitCount: Number(row.provider_unit_count ?? 0),
    skippedProviderUnitCount: Number(row.skipped_provider_unit_count ?? 0),
  };
}

function countUnitStates(units: readonly ScopeSyncBatchUnitSnapshot[]): Record<ScopeSyncBatchUnitState, number> {
  const counts = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
  for (const unit of units) counts[unit.state] += 1;
  return counts;
}

/** The providers that failed as often as the batch allows. One that was not asked, for want of credits, did not fail. */
function circuitOpenProviders(
  units: readonly Pick<ScopeSyncBatchUnitSnapshot, "state" | "providerKeys" | "errorMessage">[],
  providerFailureThreshold: number,
): readonly string[] {
  const failedByProvider: Record<string, number> = {};
  for (const unit of units.filter((unit) => unit.state === "failed" && !isBatchImportRefusal(unit.errorMessage))) {
    for (const providerKey of unit.providerKeys) {
      failedByProvider[providerKey] = (failedByProvider[providerKey] ?? 0) + 1;
    }
  }
  return Object.entries(failedByProvider)
    .filter(([, count]) => count >= providerFailureThreshold)
    .map(([providerKey]) => providerKey)
    .sort();
}

function parseJson<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function timestamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}
