import { isPgRetryableTransientError, type PgQueryable } from "@chase-sets/event-core-postgres";
import type { DurableJobWorkUnitStore } from "@chase-sets/platform-runtime/durable-job-work-units";

/** A deadlock, timeout, lost connection or competing append. Each unit reads its record again, so it can run again. */
export function isPassingConflict(error: unknown): boolean {
  return (
    isPgRetryableTransientError(error) ||
    (error instanceof Error && "code" in error && error.code === "concurrency_conflict")
  );
}

/**
 * A bulk review work unit store whose jobs wait after a unit was given back: a second after its first attempt, twice
 * as long after each later one, and a minute at most. Without the wait a unit spends all its attempts within moments,
 * while what it met lasts for seconds. The rest of its job waits with it, because units are claimed oldest first, and
 * other jobs go on.
 */
export function withBulkReviewRetryPause<TJobPayload, TJobProgress, TJobResult, TUnitPayload, TUnitResult>(
  db: PgQueryable,
  store: DurableJobWorkUnitStore<TJobPayload, TJobProgress, TJobResult, TUnitPayload, TUnitResult>,
): typeof store {
  return {
    ...store,
    claimNext: async (input) => {
      if (input.jobId) {
        return store.claimNext(input);
      }
      const jobs = await claimableJobs(db, input.jobKinds ?? null);
      if (!jobs.some((job) => job.waits)) {
        return store.claimNext(input);
      }
      for (const { jobId } of jobs.filter((job) => !job.waits)) {
        const claimed = await store.claimNext({ ...input, jobId });
        if (claimed.claim || claimed.outcome.reason === "workflow_budget_exhausted") {
          return claimed;
        }
      }
      return {
        claim: null,
        outcome: {
          workflowName: "catalog.source-observation-bulk-review",
          laneName: input.laneName ?? null,
          claimed: false,
          reason: "none_available",
          activeClaims: 0,
          workflowMaxActiveClaims: input.workflowMaxActiveClaims,
          jobMaxActiveClaims: input.jobMaxActiveClaims,
        },
      };
    },
  };
}

/** The open jobs with a unit to claim, oldest first. A claim may look at the same 32 units of each. */
async function claimableJobs(
  db: PgQueryable,
  jobKinds: readonly string[] | null,
): Promise<readonly Readonly<{ jobId: string; waits: boolean }>[]> {
  const result = await db.query<{ job_id: string; waits: boolean }>(
    `SELECT job.job_id, oldest.waits
     FROM catalog_source_observation_bulk_review_jobs AS job
     CROSS JOIN LATERAL (
       SELECT bool_or(
         unit.state = 'queued'
         AND unit.attempt_count > 0
         AND unit.updated_at > now() - LEAST(60, power(2, LEAST(unit.attempt_count - 1, 6))) * interval '1 second'
       ) AS waits
       FROM (
         SELECT open_unit.state, open_unit.attempt_count, open_unit.updated_at
         FROM catalog_source_observation_bulk_review_work_units AS open_unit
         WHERE open_unit.job_id = job.job_id
           AND open_unit.state IN ('queued', 'running')
           AND CASE open_unit.state WHEN 'queued' THEN true ELSE open_unit.claimed_until <= now() END
         ORDER BY open_unit.created_at ASC, open_unit.unit_id ASC
         LIMIT 32
       ) AS unit
     ) AS oldest
     WHERE job.status IN ('queued', 'running')
       AND ($1::text[] IS NULL OR job.job_kind = ANY($1::text[]))
       AND oldest.waits IS NOT NULL
     ORDER BY job.created_at ASC, job.job_id ASC`,
    [jobKinds],
  );
  return result.rows.map((row) => ({ jobId: row.job_id, waits: row.waits }));
}
