import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { referenceObservationKinds } from "../domain/reference-observation-kinds";
import { supersededCatalogMergeCandidateSql } from "./queries";

/** One scope's card candidates by what they still wait for. */
export type CatalogScopeCandidateCounts = Readonly<{
  /** Every card candidate except superseded ones, decided or not. */
  total: number;
  /** Promote all ready can take it: ready, or approved without a finished application. */
  ready: number;
  /** Blocking conflicts keep it from promotion. */
  blocked: number;
  /** Its evidence changed, so it needs a new import before anyone can promote it. */
  stale: number;
  /** Its promotion was applied to a Catalog Item. */
  promoted: number;
}>;

/**
 * Counts one scope's Catalog Merge Candidates in a single read of the scope's
 * index range. It leaves out the candidate that only describes the set itself,
 * which stays `ready` for good because it never becomes a Catalog Item, and the
 * superseded ones. Only the few candidates whose product form names a reference
 * kind, and the stale ones, have their members read: they are picked from the
 * scope's rows first, because as conditions on the count PostgreSQL can read
 * every scope's members for them.
 */
export async function countCatalogScopeCandidates(
  db: PgQueryable,
  scopeRecordId: string,
): Promise<CatalogScopeCandidateCounts> {
  const result = await db.query<CatalogScopeCandidateCounts>(
    `WITH scoped AS MATERIALIZED (
       SELECT candidate_id, status, applied_catalog_item_id, identity_json->>'productForm' AS product_form
         FROM catalog_merge_candidates
        WHERE scope_record_id = $1
     ), left_out AS (
       SELECT c.candidate_id FROM scoped c WHERE ${supersededCatalogMergeCandidateSql("c")}
       UNION ALL
       SELECT c.candidate_id
         FROM scoped c
        WHERE c.product_form = ANY($2::text[])
          AND NOT EXISTS (
            SELECT 1
              FROM catalog_merge_candidate_observations member
              LEFT JOIN catalog_source_observations observation ON observation.observation_id = member.observation_id
             WHERE member.candidate_id = c.candidate_id
               AND coalesce(observation.normalized->>'kind', '') <> ALL($2::text[])
          )
     )
     SELECT COUNT(*)::integer AS total,
            (COUNT(*) FILTER (
              WHERE status = 'ready' OR (status = 'promoted' AND applied_catalog_item_id IS NULL)
            ))::integer AS ready,
            (COUNT(*) FILTER (WHERE status = 'has-conflicts'))::integer AS blocked,
            (COUNT(*) FILTER (WHERE status = 'stale'))::integer AS stale,
            (COUNT(*) FILTER (WHERE status = 'promoted' AND applied_catalog_item_id IS NOT NULL))::integer AS promoted
       FROM scoped
      WHERE candidate_id NOT IN (SELECT candidate_id FROM left_out)`,
    [scopeRecordId, referenceObservationKinds],
  );
  return result.rows[0] ?? { total: 0, ready: 0, blocked: 0, stale: 0, promoted: 0 };
}
