import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { sourceObservationIntegrationScopeSummaryTable } from "../../source-observations/read-model/integration-scope-summary";
import type { CatalogLifecycleStatus } from "../../../support/runtime-support/common";
import type { CatalogScopeProductDomain, CatalogScopeRecordKind } from "../../scope-registry/domain/contract";
import type { ProviderScopeMappingConfidenceTier, ProviderScopeMappingReviewStatus } from "../domain/mapping";

// ---------------------------------------------------------------------------
// Scope coverage composite reads
//
// The unmapped-scope inbox and the per-scope coverage matrix both need a
// canonical Catalog Scope Record's identity alongside its Provider Scope
// Mapping rows. Both tables are catalog-owned (scope-registry,
// provider-scope-mapping), so this is a same-context composite read, not a
// cross-context one — it stays a plain SQL join rather than a new projection
// group.
//
// Sync/settlement status comes from the scope's Catalog Merge Candidates: a
// candidate names its scope, its members are that scope's stored observations,
// and its application says whether they became a Catalog Item. The per-provider
// observation scope summary (`catalog_source_observation_integration_scope_summaries`,
// m84) only fills in what no candidate holds. It cannot be the main source: it
// is keyed by what an observation carries (an MTGJSON card its set's name) while
// a mapping can hold the set's code, and applying a candidate does not mark its
// observations promoted.
// ---------------------------------------------------------------------------

export type ScopeRecordSummaryRow = Readonly<{
  scope_record_id: string;
  product_domain: CatalogScopeProductDomain;
  scope_kind: CatalogScopeRecordKind;
  name: string;
  official_set_code: string | null;
  release_date: string | null;
  lifecycle_status: CatalogLifecycleStatus;
}>;

export type ProviderScopeMappingWithScopeRow = Readonly<{
  mapping_id: string;
  scope_record_id: string;
  provider_key: string;
  unit_key: string;
  product_line_id: string | null;
  series_id: string | null;
  set_id: string | null;
  set_name: string | null;
  language_coordinates: unknown;
  confidence: ProviderScopeMappingConfidenceTier;
  review_status: ProviderScopeMappingReviewStatus;
  provenance: unknown;
  evidence: unknown;
  disposition?: "no-equivalent" | null;
  disposition_reason?: string | null;
  last_actor: string | null;
  last_reason: string | null;
  policy_version: string;
  proposed_at: string;
  reviewed_at: string | null;
  updated_at: string;
  scope_product_domain: CatalogScopeProductDomain;
  scope_kind: CatalogScopeRecordKind;
  scope_name: string;
  scope_official_set_code: string | null;
  scope_release_date: string | null;
  scope_lifecycle_status: CatalogLifecycleStatus;
}>;

/**
 * Every `proposed` Provider Scope Mapping, joined to its (possibly still
 * draft) canonical scope record — the unmapped-scope inbox source. Grouping
 * by scope record happens in the admin-contracts layer.
 */
export async function listUnmappedScopeInboxRows(
  db: PgQueryable,
  params: Readonly<{ limit?: number; productDomain?: CatalogScopeProductDomain }> = {},
): Promise<readonly ProviderScopeMappingWithScopeRow[]> {
  const limit = normalizePositiveInt(params.limit, 1000);
  const values: unknown[] = [];
  const productDomainCondition = params.productDomain
    ? `AND r.product_domain = $${values.push(params.productDomain)}`
    : "";
  const limitParameter = `$${values.push(limit)}`;
  const result = await db.query<ProviderScopeMappingWithScopeRow>(
    `SELECT
       m.mapping_id,
       m.scope_record_id,
       m.provider_key,
       m.unit_key,
       m.product_line_id,
       m.series_id,
       m.set_id,
       m.set_name,
       m.language_coordinates,
       m.confidence,
       m.review_status,
       m.provenance,
       m.evidence,
       m.disposition,
       m.disposition_reason,
       m.last_actor,
       m.last_reason,
       m.policy_version,
       m.proposed_at,
       m.reviewed_at,
       m.updated_at,
       r.product_domain AS scope_product_domain,
       r.scope_kind AS scope_kind,
       r.name AS scope_name,
       r.official_set_code AS scope_official_set_code,
       r.release_date AS scope_release_date,
       r.lifecycle_status AS scope_lifecycle_status
     FROM catalog_provider_scope_mappings m
     JOIN catalog_scope_records r ON r.scope_record_id = m.scope_record_id
     WHERE m.review_status = 'proposed'
       ${productDomainCondition}
     ORDER BY m.proposed_at ASC
     LIMIT ${limitParameter}`,
    values,
  );

  return result.rows;
}

/** The canonical scope record identity, for the coverage matrix header. */
export async function getScopeRecordSummary(
  db: PgQueryable,
  scopeRecordId: string,
): Promise<ScopeRecordSummaryRow | null> {
  const normalized = scopeRecordId.trim();
  if (!normalized) {
    return null;
  }

  const result = await db.query<ScopeRecordSummaryRow>(
    `SELECT scope_record_id, product_domain, scope_kind, name, official_set_code, release_date, lifecycle_status
     FROM catalog_scope_records
     WHERE scope_record_id = $1`,
    [normalized],
  );

  return result.rows[0] ?? null;
}

export type ScopeObservationSyncStatus = Readonly<{
  totalObservations: number;
  promotedObservations: number;
}>;

/**
 * One scope's sync/settlement counts per provider key, in one read. A stored
 * observation counts once, however many candidates hold it, and is promoted when
 * one of them was applied. The larger of the candidates' count and the summary's
 * wins, so observations stored before their candidates exist, or promoted without
 * one, still show when the mapping's coordinates name them.
 */
export async function listScopeObservationSyncStatuses(
  db: PgQueryable,
  scopeRecordId: string,
): Promise<ReadonlyMap<string, ScopeObservationSyncStatus>> {
  const result = await db.query<{
    provider_key: string;
    total_observations: string | number;
    promoted_observations: string | number;
  }>(
    `WITH held AS (
       SELECT member.provider_key,
              COUNT(DISTINCT member.observation_id) AS total,
              COUNT(DISTINCT member.observation_id)
                FILTER (WHERE candidate.applied_catalog_item_id IS NOT NULL) AS promoted
         FROM catalog_merge_candidates candidate
         JOIN catalog_merge_candidate_observations member ON member.candidate_id = candidate.candidate_id
        WHERE candidate.scope_record_id = $1
        GROUP BY member.provider_key
     ), summarized AS (
       SELECT summary.provider_key,
              SUM(summary.total_observations) AS total,
              SUM(summary.promoted_observations) AS promoted
         FROM ${sourceObservationIntegrationScopeSummaryTable} summary
        WHERE EXISTS (
          SELECT 1
            FROM catalog_provider_scope_mappings mapping
           WHERE mapping.scope_record_id = $1
             AND mapping.review_status IN ('accepted', 'auto-accepted')
             AND mapping.provider_key = summary.provider_key
             AND COALESCE(mapping.product_line_id, '') = summary.product_line_id
             AND COALESCE(mapping.series_id, '') = summary.series_id
             AND COALESCE(mapping.set_id, mapping.set_name) = summary.expansion_id
        )
        GROUP BY summary.provider_key
     )
     SELECT provider_key,
            GREATEST(held.total, summarized.total, 0) AS total_observations,
            GREATEST(held.promoted, summarized.promoted, 0) AS promoted_observations
       FROM held
       FULL JOIN summarized USING (provider_key)`,
    [scopeRecordId],
  );

  return new Map(
    result.rows.map((row) => [
      row.provider_key,
      {
        totalObservations: Number(row.total_observations),
        promotedObservations: Number(row.promoted_observations),
      },
    ]),
  );
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && (value as number) > 0 ? (value as number) : fallback;
}
