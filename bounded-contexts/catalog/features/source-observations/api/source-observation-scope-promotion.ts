import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { catalogMergeCandidatePromotionApplicationJobKind } from "./source-observation-merge-candidate-bulk-job-runtime";
import {
  catalogMergeCandidateBulkJobKinds,
  OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE,
  type CatalogScopePromotion,
} from "./source-observation-runtime-contracts";

const promotionKinds = ["merge-candidate-promote", catalogMergeCandidatePromotionApplicationJobKind];
const candidateKinds = [...catalogMergeCandidateBulkJobKinds, catalogMergeCandidatePromotionApplicationJobKind];

/**
 * How far the promotion of one scope is, whoever started it: the open one that runs first, else the one that was
 * started last. The job lists only have the caller's own jobs, so they can't say that a scope is being promoted.
 *
 * `ahead` counts the open jobs the worker takes before a queued one. It takes every Source Observation review job
 * before a Catalog Merge Candidate job, and those oldest first.
 */
export async function readCatalogScopePromotion(
  db: PgQueryable,
  input: Readonly<{ scopeRecordId: string; context: EventStoreContext }>,
): Promise<CatalogScopePromotion | null> {
  const result = await db.query<CatalogScopePromotion>(
    `WITH latest AS MATERIALIZED (
       SELECT job_id, created_at, status IN ('queued', 'running') AS is_open
         FROM catalog_source_observation_bulk_review_jobs
        WHERE job_kind = ANY($2::text[])
          AND payload->>'scopeRecordId' = $1
        ORDER BY is_open DESC,
                 CASE WHEN status IN ('queued', 'running') THEN created_at END ASC,
                 created_at DESC,
                 job_id ASC
        LIMIT 1
     )
     SELECT CASE WHEN job.status = 'failed' AND job.error_message = $4 THEN 'cancelled' ELSE job.status END AS status,
            (job.progress->>'completed')::integer AS completed,
            (job.progress->>'total')::integer AS total,
            coalesce(job.progress->'counts'->>'failed', job.result->>'failed', '0')::integer AS failed,
            CASE WHEN job.status = 'queued' THEN (
              SELECT count(*)::integer
                FROM catalog_source_observation_bulk_review_jobs AS other
               WHERE other.status IN ('queued', 'running')
                 AND (other.job_kind <> ALL($3::text[])
                   OR (other.created_at, other.job_id) < (latest.created_at, latest.job_id))
            ) ELSE 0 END AS ahead,
            CASE WHEN job.event_context->>'tenantId' = $5
                  AND job.event_context->'audit'->>'forAccountId' = $6
                  AND job.event_context->'audit'->>'performedByUserId' = $7
                 THEN job.job_id END AS "ownJobId"
       FROM latest
       JOIN catalog_source_observation_bulk_review_jobs AS job USING (job_id)`,
    [
      input.scopeRecordId,
      promotionKinds,
      candidateKinds,
      OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE,
      String(input.context.tenantId),
      String(input.context.audit.forAccountId),
      String(input.context.audit.performedByUserId),
    ],
  );
  return result.rows[0] ?? null;
}

/**
 * Counts one scope's promoted cards with a source record that an import wrote since the last finished promotion
 * started, and that differs from the one reviewed. An import leaves their Items alone, so only another promotion
 * brings them up to date. A finished promotion settles them all, also the changes it did not take over. With no
 * finished promotion kept any more, every card that differs counts.
 */
export async function countNewerPromotedCards(db: PgQueryable, scopeRecordId: string): Promise<number> {
  const result = await db.query<{ newer: number }>(
    `SELECT count(*)::integer AS newer
       FROM catalog_merge_candidates AS candidate
      WHERE candidate.scope_record_id = $1
        AND candidate.status = 'promoted'
        AND candidate.applied_catalog_item_id IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM catalog_merge_candidate_observations AS member
            JOIN catalog_source_observations AS observation USING (observation_id)
           WHERE member.candidate_id = candidate.candidate_id
             AND observation.source_record_hash <> member.source_record_hash
             AND observation.updated_at > coalesce((
               SELECT max(job.created_at)
                 FROM catalog_source_observation_bulk_review_jobs AS job
                WHERE job.job_kind = ANY($2::text[])
                  AND job.status = 'completed'
                  AND job.payload->>'scopeRecordId' = $1
             ), '-infinity'::timestamptz)
        )`,
    [scopeRecordId, promotionKinds],
  );
  return result.rows[0]?.newer ?? 0;
}
