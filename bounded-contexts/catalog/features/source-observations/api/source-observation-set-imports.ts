import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * The sets with an import that is queued or running: one that waits in a Scope Sync Batch, or a provider's own import
 * job, which the browser extension may answer. A job names its set through the sync that started it; a later sync that
 * found it open only links it, which the set's sync state says.
 *
 * Nothing ends a sync that was interrupted while it queued its imports, nor the batch unit linked to it. So neither is
 * asked once the unit has its sync: only the jobs are, and those end by themselves. A unit that waits behind a stopped
 * provider stays queued until an operator retries or cancels its batch.
 */
const setsBeingImportedSql = `WITH import AS MATERIALIZED (
         SELECT job_id, payload->>'syncRunId' AS sync_run_id
           FROM catalog_source_observation_integration_durable_jobs
          WHERE job_kind IN ('import', 'extension-sealed-products') AND status IN ('queued', 'running')
       ), importing AS (
         SELECT unit.scope_record_id
           FROM catalog_scope_sync_batch_units AS unit
           JOIN catalog_scope_sync_batches AS batch ON batch.batch_id = unit.batch_id
          WHERE (unit.state = 'queued' OR (unit.state = 'running' AND unit.sync_run_id IS NULL))
            AND batch.status IN ('queued', 'running')
         UNION
         SELECT run.payload->'scope'->'reference'->>'scopeRecordId'
           FROM import
           JOIN catalog_source_observation_integration_durable_jobs AS run
             ON run.job_id = import.sync_run_id AND run.job_kind = 'catalog-sync-scope'
         UNION
         SELECT state.scope_record_id
           FROM import
           JOIN catalog_scope_sync_state AS state ON state.last_job_id = import.job_id
       )`;

/** These sets can't be promoted yet: their import could still change cards the promotion has passed. */
export class CatalogSetImportRunningError extends Error {
  readonly setNames: readonly string[];

  constructor(setNames: readonly string[]) {
    super(`An import is still queued or running for: ${setNames.join(", ")}.`);
    this.name = "CatalogSetImportRunningError";
    this.setNames = setNames;
  }
}

export async function isCatalogSetBeingImported(db: PgQueryable, scopeRecordId: string): Promise<boolean> {
  const { rows } = await db.query(
    `${setsBeingImportedSql}
     SELECT 1 FROM importing WHERE scope_record_id = $1 LIMIT 1`,
    [scopeRecordId],
  );
  return rows.length > 0;
}

/** Refuses to promote a set that is being imported, or observations whose cards are in one. */
export async function refusePromotionDuringSetImport(
  db: PgQueryable,
  chosen: Readonly<{ scopeRecordId: string }> | Readonly<{ observationIds: readonly string[] }>,
): Promise<void> {
  const [isChosen, value] =
    "scopeRecordId" in chosen
      ? ["importing.scope_record_id = $1", chosen.scopeRecordId]
      : [
          `EXISTS (
             SELECT 1
               FROM catalog_merge_candidates AS candidate
               JOIN catalog_merge_candidate_observations AS member ON member.candidate_id = candidate.candidate_id
              WHERE candidate.scope_record_id = importing.scope_record_id
                AND member.observation_id = ANY($1::text[])
           )`,
          chosen.observationIds,
        ];
  const { rows } = await db.query<{ name: string }>(
    `${setsBeingImportedSql}
     SELECT coalesce(record.name, importing.scope_record_id) AS name
       FROM importing
       LEFT JOIN catalog_scope_records AS record ON record.scope_record_id = importing.scope_record_id
      WHERE ${isChosen}
      ORDER BY name ASC, importing.scope_record_id ASC`,
    [value],
  );
  if (rows.length > 0) throw new CatalogSetImportRunningError(rows.map((row) => row.name));
}
