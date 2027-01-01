import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { batchImportRefusal, notConfirmed } from "../domain/import-credits";
import { lockCountHeadroom, type CountStore } from "./count-store";

/** The import's place in its batch. `attempt` is the claim it starts for; `syncRunId` is the run that starts it. */
type BatchImport = Readonly<{ batchId: string; scopeRecordId: string; attempt?: number; syncRunId: string }>;

const notImporting = "This batch no longer imports the set.";

type PlannedUnit = Readonly<{ unitKey: string; estimate: { estimatedRequestCount: number | null } }>;
type ConfirmedUnit = PlannedUnit & Readonly<{ selected?: boolean }>;

/**
 * What the imports at Scrydex took or may take: those of batch `$1`, and those since `$2` that no other batch's limit
 * holds. Each takes what it was planned with, what the operator confirmed or what it asked, whichever is most, and
 * that for each of its attempts. One that nobody planned is known only once it has completed and each of its sets says
 * what it asked. One that ended before it began took nothing. The last two columns say how many there are of which
 * nothing is known.
 */
const importsSql = `WITH import AS (
         SELECT job.payload->'scope'->>'ingestionUnitKey' AS unit_key,
                job.status, job.result, job.attempt_count, job.completed_at,
                run.job_id AS run_id, run.payload->'preview'->'units' AS units,
                run.payload->'scope'->'reference'->>'scopeRecordId' AS scope_record_id,
                run.created_at >= batch.created_at AS is_since_batch
         FROM catalog_source_observation_integration_durable_jobs AS job
         JOIN catalog_scope_sync_batches AS batch ON batch.batch_id = $1
         LEFT JOIN catalog_source_observation_integration_durable_jobs AS run
           ON run.job_id = job.payload->>'syncRunId' AND run.job_kind = 'catalog-sync-scope'
         WHERE job.job_kind = 'import'
           AND lower(btrim(job.payload->'scope'->>'provider')) = 'scrydex'
           AND NOT (job.started_at IS NULL AND job.completed_at IS NOT NULL)
           AND (run.created_at >= batch.created_at OR job.completed_at IS NULL
                OR job.completed_at > $2::timestamptz)
     ), estimate AS (
         SELECT import.*,
                (own.batch_id IS NOT NULL AND import.is_since_batch) IS TRUE AS is_own,
                import.completed_at IS NULL OR $2::timestamptz IS NULL OR import.completed_at > $2::timestamptz
                    AS is_since,
                EXISTS (
                    SELECT FROM catalog_scope_sync_batch_units AS other
                    JOIN catalog_scope_sync_batches AS holder ON holder.batch_id = other.batch_id
                    WHERE other.sync_run_id = import.run_id AND other.batch_id <> $1
                      AND (holder.status IN ('queued', 'running') OR $2::timestamptz IS NULL
                           OR holder.updated_at > $2::timestamptz)
                ) AS is_held,
                (SELECT max((planned->'estimate'->'estimatedRequestCount')::text::numeric)
                 FROM (SELECT jsonb_array_elements(CASE jsonb_typeof(of.units) WHEN 'array' THEN of.units END) AS planned
                       FROM (VALUES (import.units), (own.plan->'participationPreview'->'units')) AS of(units)) AS every
                 WHERE planned->>'unitKey' = import.unit_key
                   AND jsonb_typeof(planned->'estimate'->'estimatedRequestCount') = 'number') AS planned,
                (SELECT sum((outcome->'providerUsageEvidence'->'actualRequestCount')::text::numeric)
                 FROM jsonb_array_elements(CASE jsonb_typeof(import.result->'outcomes')
                     WHEN 'array' THEN import.result->'outcomes' END) AS outcome
                 WHERE jsonb_typeof(outcome->'providerUsageEvidence'->'actualRequestCount') = 'number') AS actual,
                import.status = 'completed' AND NOT EXISTS (
                    SELECT FROM jsonb_array_elements(CASE jsonb_typeof(import.result->'outcomes')
                        WHEN 'array' THEN import.result->'outcomes' END) AS outcome
                    WHERE jsonb_typeof(outcome->'providerUsageEvidence'->'actualRequestCount') IS DISTINCT FROM 'number'
                ) AS is_told
         FROM import
         LEFT JOIN catalog_scope_sync_batch_units AS own
           ON own.batch_id = $1 AND own.scope_record_id = import.scope_record_id
     ), took AS (
         SELECT is_own, is_since AND (is_own OR NOT is_held) AS is_open,
                CASE WHEN planned IS NOT NULL OR is_told THEN ceil(greatest(planned, actual)) END
                    * greatest(attempt_count, 1) AS requests
         FROM estimate
     )
     SELECT coalesce(sum(requests) FILTER (WHERE is_own), 0)::text AS own,
            coalesce(sum(requests) FILTER (WHERE is_open), 0)::text AS open,
            count(*) FILTER (WHERE is_own AND requests IS NULL)::text AS own_unknown,
            count(*) FILTER (WHERE is_open AND requests IS NULL)::text AS open_unknown
     FROM took`;

/**
 * Stores one more Scrydex import of a batch, or throws why it may not ask. It reads only Catalog's own rows, so nothing
 * is asked or paid to find out. The lock is held until the import is stored: a cancel takes it too, so it either sees
 * the import or stops it here.
 */
export function storeBatchImport<T>(
  pool: PgTransactionalPool,
  counts: CountStore,
  input: BatchImport & Readonly<{ unit: PlannedUnit }>,
  store: (tx: PgQueryable) => Promise<T>,
): Promise<T> {
  return withPgTransaction(pool, async (tx) => {
    await lockCountHeadroom(tx, counts.slot);
    const batch = await readBatch(tx, input);
    if (!batch.isImporting) throw new Error(notImporting);
    // A browser run may be continued by a second worker, after its paid import has asked and ended.
    const asked = await tx.query(
      `SELECT 1 FROM catalog_source_observation_integration_durable_jobs
       WHERE job_kind = 'import' AND payload->>'syncRunId' = $1 AND payload->'scope'->>'ingestionUnitKey' = $2
       LIMIT 1`,
      [input.syncRunId, input.unit.unitKey],
    );
    if (asked.rows.length > 0) throw new Error("This run already asked Scrydex for the set. Retry the set.");
    // The set is planned again when it starts. Other batches are kept off only what the operator confirmed here.
    const confirmed = batch.confirmed.filter((unit) => unit.unitKey === input.unit.unitKey && unit.selected === true);
    if (confirmed.length === 0) throw new Error(notConfirmed);
    const month = await counts.importCredits(tx);
    const { rows } = await tx.query<{ own: string; open: string; own_unknown: string; open_unknown: string }>(
      importsSql,
      [input.batchId, month?.since ?? null],
    );
    const took = rows[0]!;
    const known = (requests: string, unknown: string) => (Number(unknown) === 0 ? Number(requests) : null);
    const open = known(took.open, took.open_unknown);
    const planned = [input.unit, ...confirmed].flatMap((unit) => unit.estimate.estimatedRequestCount ?? []);
    const refusal = batchImportRefusal({
      needs: planned.length > 0 ? Math.max(...planned) : null,
      limit: batch.limit,
      asked: known(took.own, took.own_unknown),
      // The month holds the whole limit of the batch. Of that only what it asked for counts here.
      left: month === null || open === null ? null : month.left + batch.limit - open,
    });
    if (refusal) throw new Error(refusal);
    // Linked with the import it pays for, so whoever takes the set over follows this run and starts no other.
    const linked = await tx.query(
      `UPDATE catalog_scope_sync_batch_units SET sync_run_id = $3, updated_at = now()
       WHERE batch_id = $1 AND scope_record_id = $2 AND state = 'running'
         AND attempt_count = coalesce($4::integer, attempt_count) AND coalesce(sync_run_id, $3) = $3
       RETURNING scope_record_id`,
      [input.batchId, input.scopeRecordId, input.syncRunId, input.attempt ?? null],
    );
    if (linked.rows.length === 0) throw new Error(notImporting);
    return store(tx);
  });
}

/**
 * Every Scrydex import that has not ended, and the batch that started it, as its run says. For a run stored before runs
 * said so, it is the batch linked to it, else the last batch with the set that was there before the run.
 */
export const activePaidImportsSql = `SELECT job.job_id, batch.batch_id, batch.scope_record_id,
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

/** Whether a paid import belongs to a batch that was cancelled. It may be one that the cancel could not reach. */
export async function isPaidImportCancelled(db: PgQueryable, jobId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM (${activePaidImportsSql}) AS import
     JOIN catalog_scope_sync_batches batch ON batch.batch_id = import.batch_id
     WHERE import.job_id = $1 AND batch.status = 'cancelled'`,
    [jobId],
  );
  return rows.length > 0;
}

/**
 * A worker that stalled may come back after its set was cancelled and started again, or after another worker took its
 * claim over and linked a run. The set is then no longer its to import.
 */
async function readBatch(db: PgQueryable, input: BatchImport) {
  const { rows } = await db.query<{
    scrydex_limit: string | null;
    confirmed: readonly ConfirmedUnit[] | null;
    is_importing: boolean;
  }>(
    `SELECT batch.budget->'creditedProviderRequestLimits'->>'scrydex' AS scrydex_limit,
            unit.plan->'participationPreview'->'units' AS confirmed,
            batch.status IN ('queued', 'running') AND unit.state = 'running'
              AND unit.attempt_count = coalesce($3::integer, unit.attempt_count)
              AND coalesce(unit.sync_run_id, $4) = $4 AS is_importing
     FROM catalog_scope_sync_batches AS batch
     JOIN catalog_scope_sync_batch_units AS unit ON unit.batch_id = batch.batch_id
     WHERE batch.batch_id = $1 AND unit.scope_record_id = $2`,
    [input.batchId, input.scopeRecordId, input.attempt ?? null, input.syncRunId],
  );
  return {
    limit: Number(rows[0]?.scrydex_limit ?? 0),
    confirmed: rows[0]?.confirmed ?? [],
    isImporting: rows[0]?.is_importing === true,
  };
}
