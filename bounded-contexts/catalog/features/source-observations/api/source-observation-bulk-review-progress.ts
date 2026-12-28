import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { parseJsonField } from "./source-observation-job-serialization";
import type { BulkSourceObservationProgress } from "./source-observation-runtime-contracts";

/**
 * The progress a bulk review job's row holds while another of its units is open,
 * or null when none is. A worker that ended a unit asks this in the transaction
 * that ended it and holds the job's row, so of two units ending together only
 * the later finds none open.
 *
 * While there is one, the job is one unit further than its row says. That costs
 * the same however many units it has. The unit that leaves none open reads them
 * all, for the complete result.
 */
export async function bulkReviewProgressWhileUnitsAreOpen(
  queryable: PgQueryable,
  jobId: string,
): Promise<BulkSourceObservationProgress | null> {
  const open = await queryable.query<{ progress: unknown }>(
    `SELECT progress
     FROM catalog_source_observation_bulk_review_jobs
     WHERE job_id = $1
       AND EXISTS (
         SELECT 1
         FROM catalog_source_observation_bulk_review_work_units
         WHERE job_id = $1
           AND state IN ('queued', 'running')
       )`,
    [jobId],
  );
  const row = open.rows[0];
  return row ? parseJsonField<BulkSourceObservationProgress>(row.progress, "progress") : null;
}
