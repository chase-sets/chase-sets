import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export type ProfileLifecycleBlockingJob = Readonly<{
  jobId: string;
  jobKind: "integration" | "bulk-review";
  action: "import" | "reapply" | "promote";
  status: string;
  providerKey: string | null;
  profileVersion: string | null;
}>;

export type ProfileLifecycleBlockingJobs = Readonly<{
  /** Every waiting or running job that blocks, whoever started it. */
  count: number;
  /** At most ten of them, and only those the caller started. */
  jobs: readonly ProfileLifecycleBlockingJob[];
}>;

const ownJobLimit = 10;

/**
 * The waiting and running jobs that a change of a provider's profile version would race. Rejecting and deferring
 * execute no provider mapping, so they do not count. A job that names no provider can touch any provider, so it does.
 */
export async function readProfileLifecycleBlockingJobs(
  db: PgQueryable,
  input: Readonly<{ providerKey: string; context: EventStoreContext | null }>,
): Promise<ProfileLifecycleBlockingJobs> {
  const result = await db.query<{ blocking_count: number; own_jobs: readonly ProfileLifecycleBlockingJob[] }>(
    `WITH active AS (
       SELECT job_id, 'integration' AS job_kind, payload->>'action' AS action, status, event_context, created_at,
              COALESCE(payload->'profileSnapshot'->>'providerKey', payload->'scope'->>'provider') AS provider_key,
              payload->'profileSnapshot'->>'profileVersion' AS profile_version
       FROM catalog_source_observation_integration_durable_jobs
       WHERE status IN ('queued', 'running')
         AND payload->>'action' IN ('import', 'reapply')
       UNION ALL
       SELECT job_id, 'bulk-review', payload->>'action', status, event_context, created_at,
              payload->'scope'->>'provider', NULL
       FROM catalog_source_observation_bulk_review_jobs
       WHERE status IN ('queued', 'running')
         AND payload->>'action' IN ('promote', 'reapply')
     ),
     blocking AS (
       SELECT * FROM active
       WHERE COALESCE(btrim(provider_key), '') = '' OR lower(btrim(provider_key)) = $1
     ),
     own AS (
       SELECT * FROM blocking
       WHERE $2::text IS NOT NULL
         AND event_context->>'tenantId' = $2
         AND event_context->'audit'->>'forAccountId' IS NOT DISTINCT FROM $3::text
         AND event_context->'audit'->>'performedByUserId' IS NOT DISTINCT FROM $4::text
       ORDER BY created_at ASC, job_id ASC
       LIMIT ${ownJobLimit}
     )
     SELECT (SELECT COUNT(*)::integer FROM blocking) AS blocking_count,
            COALESCE(
              (SELECT jsonb_agg(
                        jsonb_build_object(
                          'jobId', job_id, 'jobKind', job_kind, 'action', action, 'status', status,
                          'providerKey', provider_key, 'profileVersion', profile_version
                        )
                        ORDER BY created_at ASC, job_id ASC
                      )
               FROM own),
              '[]'::jsonb
            ) AS own_jobs`,
    [
      input.providerKey.trim().toLowerCase(),
      input.context?.tenantId ?? null,
      input.context?.audit?.forAccountId ?? null,
      input.context?.audit?.performedByUserId ?? null,
    ],
  );
  const row = result.rows[0]!;
  return { count: row.blocking_count, jobs: row.own_jobs };
}
