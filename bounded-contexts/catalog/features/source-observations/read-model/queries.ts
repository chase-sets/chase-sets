import type { JsonValue } from "@chase-sets/primitives/json";
import {
  buildPaginationClause,
  escapeLikePattern,
  executeListQuery,
  type ListParams,
  type ListResult,
  type PgQueryable,
} from "@chase-sets/event-core-postgres";
import { catalogIsoUtcListSql, catalogIsoUtcTimestamp } from "../../../support/runtime-support/iso-utc-timestamp";
import type { CatalogAttentionSourceWindow } from "../../attention-queue/read-model/attention-item";
import { catalogAttentionItemParkedSql } from "../../attention-queue/read-model/dismissal-queries";
import type { SourceObservationNormalized } from "../domain/domain";
import type { CatalogPromotionDisplayIdentityEvidence } from "../api/promotion/promotion-display-identity";
import type {
  CatalogMergeCandidateExternalCatalogItemReference,
  CatalogMergeCandidateExternalProductReference,
  CatalogMergeCandidateFieldProvenance,
  CatalogMergeCandidateIdentity,
  CatalogMergeCandidatePromotionIntent,
  CatalogMergeCandidateStatus,
  CatalogMergeCandidateWarning,
  CatalogMergeCandidateConflict,
  CatalogMergeCandidateObservationMember,
} from "../domain/catalog-merge-candidate";
import {
  sourceObservationIntegrationScopeSummaryTable,
  sourceObservationProductLineIdExpression,
  sourceObservationProductLineNameExpression,
} from "./integration-scope-summary";

export type SourceObservationListRow = Readonly<{
  observation_id: string;
  sync_run_id: string | null;
  provider_key: string;
  external_key: string;
  source_url: string;
  language_code: string;
  source_record_hash: string;
  source_updated_at: string | null;
  observed_at: string;
  source_profile_key: string;
  source_profile_version: string;
  source_mapping_fingerprint: string;
  normalized: SourceObservationNormalized;
  status: string;
  status_reason: string | null;
  promoted_catalog_item_id: string | null;
  promoted_reference_record_id: string | null;
  promoted_at: string | null;
  promotion_profile_key: string | null;
  promotion_profile_version: string | null;
  promotion_plan_fingerprint: string | null;
  updated_at: string;
}>;

export type SourceObservationDetailRow = SourceObservationListRow &
  Readonly<{
    source_payload: JsonValue;
  }>;

export type SourceObservationFilterScope = Readonly<{
  search?: string;
  status?: string;
  syncRunId?: string;
  provider?: string;
  language?: string;
  productLineId?: string;
  seriesId?: string;
  expansionId?: string;
  setId?: string;
  /** The normalized observation kind a profile's mapping takes, which keeps a unit's work to its own observations. */
  normalizedKind?: string;
}>;

export type CatalogMergeCandidateListRow = Readonly<{
  candidate_id: string;
  scope_record_id?: string;
  identity_fingerprint: string;
  sync_run_ids_json: readonly string[];
  status: CatalogMergeCandidateStatus;
  status_reason: string | null;
  identity_json: CatalogMergeCandidateIdentity &
    Readonly<{
      printedProductName: string;
      setName: string | null;
      productLineName: string;
    }>;
  matched_catalog_item_id: string | null;
  matched_product_ids_json: readonly string[];
  proposed_catalog_item_facts_json: JsonValue;
  proposed_external_catalog_item_references_json: readonly CatalogMergeCandidateExternalCatalogItemReference[];
  proposed_external_product_references_json: readonly CatalogMergeCandidateExternalProductReference[];
  conflicts_json: readonly CatalogMergeCandidateConflict[];
  warnings_json: readonly CatalogMergeCandidateWarning[];
  field_provenance_json: readonly CatalogMergeCandidateFieldProvenance[];
  membership_json: readonly CatalogMergeCandidateObservationMember[];
  promotion_intent: CatalogMergeCandidatePromotionIntent;
  created_at: string;
  updated_at: string;
  stale_at: string | null;
  // The candidate's stream version the row shows: an update or split names it as the one the
  // operator saw, and the Catalog API refuses it once the candidate has moved on.
  last_stream_version: number;
  // The candidate's completed application, when it has one: the Catalog Item it produced
  // and how. Durable, unlike the age-swept bulk job that reported it.
  applied_catalog_item_id?: string | null;
  applied_mode?: string | null;
  application_approval_version?: number | null;
  application_plan_fingerprint?: string | null;
  observation_count: number;
}>;

export type CatalogMergeCandidateFilterScope = Readonly<{
  search?: string;
  status?: CatalogMergeCandidateStatus | "";
  syncRunId?: string;
  identityFingerprint?: string;
  scopeRecordId?: string;
  matchedCatalogItemId?: string;
  provider?: string;
  language?: string;
  productLineId?: string;
  productLineName?: string;
  expansionId?: string;
  setId?: string;
}>;

/** Scope counts and content fingerprint: never validation evidence on their own. */
export type SourceObservationPromotionScopePreview = Readonly<{
  matched: number;
  eligible: number;
  terminal: number;
  scope: Required<SourceObservationFilterScope>;
  // A content fingerprint over the exact eligible observations this preview
  // computed from: MD5 of their sorted `observation_id:source_record_hash`
  // pairs. Any change to which observations are eligible, or to any eligible
  // observation's own content, changes this value — so a preview checkpoint
  // built from it self-invalidates instead of relying on aggregate counts that
  // can coincidentally still match after a change.
  fingerprint: string;
}>;

/** One bounded, per-observation planning diagnostic from read-only validation. */
export type SourceObservationPromotionPreviewDiagnostic = Readonly<{
  observationId: string;
  code: string;
  path: string;
  diagnosticText: string;
  /** False only for the degraded identity an explicit draft choice carries visibly. */
  blocking: boolean;
  /** Structured resolver evidence; present only on `display-identity-unresolvable`. */
  displayIdentity?: CatalogPromotionDisplayIdentityEvidence;
}>;

/**
 * Read-only validation executed by the preview over a bounded page of eligible
 * observations (observation-id order). Rows outside `coveredObservationIds`
 * were NOT validated and are never called safe; `continuation` names the
 * observation id to continue from when coverage is partial.
 */
export type SourceObservationPromotionValidation = Readonly<{
  promoteAsDraft: boolean;
  pageLimit: number;
  coveredObservationIds: readonly string[];
  coverage: "complete" | "partial";
  continuation: string | null;
  diagnostics: readonly SourceObservationPromotionPreviewDiagnostic[];
}>;

export type SourceObservationPromotionPreview = SourceObservationPromotionScopePreview &
  Readonly<{ validation: SourceObservationPromotionValidation }>;

export type SourceObservationReapplyPreview = Readonly<{
  matched: number;
  eligible: number;
  ineligible: number;
  scope: Required<SourceObservationFilterScope>;
  impact: SourceObservationReplayImpactSummary;
}>;

export type SourceObservationExternalReferenceImpactSample = Readonly<{
  observationId: string;
  referenceKind: "catalog-item-reference" | "product-reference";
  providerKey: string;
  externalKey: string;
  catalogItemId: string | null;
}>;

export type SourceObservationReplayImpactSummary = Readonly<{
  matchedObservations: number;
  eligibleObservations: number;
  blockedObservations: number;
  impactedCatalogItemCount: number;
  impactedCatalogItemIds: readonly string[];
  externalReferenceCount: number;
  externalReferenceSamples: readonly SourceObservationExternalReferenceImpactSample[];
  sampleObservationIds: readonly string[];
}>;

export type SourceObservationLifecycleImpactOperation = "activation" | "rollback" | "deprecate" | "retire";

export type SourceObservationLifecycleImpactSummary = Readonly<{
  referencedObservationCount: number;
  sourceProfileReferenceCount: number;
  promotionProfileReferenceCount: number;
  impactedCatalogItemCount: number;
  impactedCatalogItemIds: readonly string[];
  externalReferenceCount: number;
  externalReferenceSamples: readonly SourceObservationExternalReferenceImpactSample[];
  sampleObservationIds: readonly string[];
}>;

const sourceObservationListColumns = `observation_id,
       sync_run_id,
       provider_key,
       external_key,
       source_url,
       language_code,
       source_record_hash,
       ${catalogIsoUtcTimestamp("source_updated_at")},
       ${catalogIsoUtcTimestamp("observed_at")},
       source_profile_key,
       source_profile_version,
       source_mapping_fingerprint,
       normalized,
       status,
       status_reason,
       promoted_catalog_item_id,
       promoted_reference_record_id,
       ${catalogIsoUtcTimestamp("promoted_at")},
       promotion_profile_key,
       promotion_profile_version,
       promotion_plan_fingerprint,
       ${catalogIsoUtcTimestamp("updated_at")}`;

export type SourceObservationIntegrationScopeRow = Readonly<{
  provider_key: string;
  language_code: string;
  expansion_id: string;
  expansion_name: string;
  series_id: string;
  series_name: string;
  product_line_id: string;
  product_line_name: string;
  total_observations: number;
  observed_observations: number;
  changed_observations: number;
  promoted_observations: number;
  rejected_observations: number;
  first_observed_at: string;
  latest_observed_at: string;
  latest_source_updated_at: string | null;
}>;

export async function listSourceObservations(
  db: PgQueryable,
  params: ListParams & SourceObservationFilterScope = {},
): Promise<ListResult<SourceObservationListRow>> {
  const filter = buildSourceObservationFilter(params, { includeListFilters: true });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const pagination = buildPaginationClause(params, filter.values.length + 1);
  const countSql = `SELECT COUNT(*) as count FROM catalog_source_observations ${where}`;
  const listSql = `SELECT ${sourceObservationListColumns}
                   FROM catalog_source_observations
                   ${where}
                   ORDER BY observed_at DESC, observation_id ASC
                   ${pagination.sql}`;

  return executeListQuery<SourceObservationListRow>(db, countSql, listSql, filter.values, [
    ...filter.values,
    ...pagination.values,
  ]);
}

export async function listCatalogMergeCandidates(
  db: PgQueryable,
  params: ListParams & CatalogMergeCandidateFilterScope = {},
): Promise<ListResult<CatalogMergeCandidateListRow>> {
  const filter = buildCatalogMergeCandidateFilter(params);
  let values = [...filter.values];
  const conditions = [...filter.conditions];
  if (params.search?.trim()) {
    values.push(`%${escapeLikePattern(params.search.trim())}%`);
    const param = `$${values.length}`;
    conditions.push(
      `(c.candidate_id ILIKE ${param} ESCAPE '\\' OR c.identity_fingerprint ILIKE ${param} ESCAPE '\\' OR c.scope_record_id ILIKE ${param} ESCAPE '\\' OR (c.proposed_catalog_item_facts_json->>'name') ILIKE ${param} ESCAPE '\\' OR coalesce(c.proposed_catalog_item_facts_json->>'setName', c.proposed_catalog_item_facts_json->>'expansionName') ILIKE ${param} ESCAPE '\\' OR (c.identity_json->>'collectorNumber') ILIKE ${param} ESCAPE '\\' OR c.matched_catalog_item_id ILIKE ${param} ESCAPE '\\')`,
    );
  }
  const scopeCondition = buildCatalogMergeCandidateObservationScopeCondition(params, values);
  if (scopeCondition) {
    conditions.push(scopeCondition);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const pagination = buildPaginationClause(params, values.length + 1);
  const countSql = `SELECT COUNT(*) as count FROM catalog_merge_candidates c ${where}`;
  const listSql = `SELECT c.candidate_id,
                          c.scope_record_id,
                          c.identity_fingerprint,
                          c.sync_run_ids_json,
                          c.status,
                          c.status_reason,
                          c.identity_json || jsonb_build_object(
                            'printedProductName', coalesce(c.proposed_catalog_item_facts_json->>'name', ''),
                            'setName', coalesce(c.proposed_catalog_item_facts_json->>'setName', c.proposed_catalog_item_facts_json->>'expansionName'),
                            'productLineName', coalesce(c.proposed_catalog_item_facts_json->>'productLineName', '')
                          ) AS identity_json,
                          c.matched_catalog_item_id,
                          c.matched_product_ids_json,
                          c.proposed_catalog_item_facts_json,
                          c.proposed_external_catalog_item_references_json,
                          c.proposed_external_product_references_json,
                          c.conflicts_json,
                          c.warnings_json,
                          c.field_provenance_json,
                          c.promotion_intent,
                          ${catalogIsoUtcTimestamp("c.created_at", "created_at")},
                          ${catalogIsoUtcTimestamp("c.updated_at", "updated_at")},
                          ${catalogIsoUtcTimestamp("c.stale_at", "stale_at")},
                          c.last_stream_version::integer AS last_stream_version,
                          c.applied_catalog_item_id,
                          c.applied_mode,
                          c.application_approval_version::integer AS application_approval_version,
                          c.application_plan_fingerprint,
                          COALESCE(m.observation_count, 0)::integer AS observation_count,
                          COALESCE(m.membership_json, '[]'::jsonb) AS membership_json
                   FROM catalog_merge_candidates c
                   LEFT JOIN LATERAL (
                     SELECT COUNT(*)::integer AS observation_count,
                            jsonb_agg(
                              jsonb_build_object(
                                'observationId', observation_id,
                                'syncRunId', sync_run_id,
                                'providerKey', provider_key,
                                'externalKey', external_key,
                                'sourceRecordHash', source_record_hash,
                                'sourceProfileKey', source_profile_key,
                                'sourceProfileVersion', source_profile_version,
                                'sourceMappingFingerprint', source_mapping_fingerprint,
                                'observedAt', observed_at,
                                'addedAt', added_at
                              )
                              ORDER BY observation_id ASC
                            ) AS membership_json
                     FROM catalog_merge_candidate_observations
                     WHERE candidate_id = c.candidate_id
                   ) m ON true
                   ${where}
                   ORDER BY c.updated_at DESC, c.candidate_id ASC
                   ${pagination.sql}`;

  return executeListQuery<CatalogMergeCandidateListRow>(db, countSql, listSql, values, [
    ...values,
    ...pagination.values,
  ]);
}

// The columns an attention-queue merge item needs: blocking conflicts and members
// are counted in SQL, so no conflict, membership or provenance payload is read.
export type CatalogMergeCandidateAttentionRow = Readonly<{
  candidate_id: string;
  scope_record_id: string | null;
  status: CatalogMergeCandidateStatus;
  status_reason: string | null;
  blocking_conflict_count: number;
  observation_count: number;
  created_at: string;
  updated_at: string;
  stale_at: string | null;
}>;

export type CatalogMergeCandidateAttentionPage = Readonly<{
  conflictTotal: number;
  staleTotal: number;
  rows: readonly CatalogMergeCandidateAttentionRow[];
}>;

/**
 * True for a candidate a repeat import superseded: it is stale and released every
 * Source Observation to its successors, so nobody can review or promote it. Only
 * supersession empties a candidate, and it never happens to a reviewed one. A
 * later import that regenerates the candidate gives it members again.
 */
export function supersededCatalogMergeCandidateSql(alias: string): string {
  return `(${alias}.status = 'stale'
        AND NOT EXISTS (
          SELECT 1 FROM catalog_merge_candidate_observations released_member
           WHERE released_member.candidate_id = ${alias}.candidate_id
        ))`;
}

/**
 * Attention queue: merge candidates in `has-conflicts` (critical) or `stale`
 * (warning), without superseded ones. Counts each status's unparked cohort and
 * reads one window in queue order: conflicts before stale, oldest first within
 * each, then candidate id.
 */
export async function readCatalogMergeCandidateAttentionWindow(
  db: PgQueryable,
  window: CatalogAttentionSourceWindow,
): Promise<CatalogMergeCandidateAttentionPage> {
  const cohort = `FROM catalog_merge_candidates c
     WHERE c.status IN ('has-conflicts', 'stale')
       AND NOT ${supersededCatalogMergeCandidateSql("c")}
       AND NOT ${catalogAttentionItemParkedSql("'merge-conflict:' || c.candidate_id", "$1")}`;
  const [count, page] = await Promise.all([
    db.query<{ conflict_total: number; stale_total: number }>(
      `SELECT COUNT(*) FILTER (WHERE c.status = 'has-conflicts')::integer AS conflict_total,
              COUNT(*) FILTER (WHERE c.status = 'stale')::integer AS stale_total
       ${cohort}`,
      [window.now],
    ),
    window.limit > 0
      ? db.query<CatalogMergeCandidateAttentionRow>(
          `SELECT c.candidate_id,
                  c.scope_record_id,
                  c.status,
                  c.status_reason,
                  (SELECT COUNT(*)::integer
                   FROM jsonb_array_elements(
                     CASE WHEN jsonb_typeof(c.conflicts_json) = 'array' THEN c.conflicts_json ELSE '[]'::jsonb END
                   ) AS conflict_entry(value)
                   WHERE conflict_entry.value->>'severity' = 'blocking') AS blocking_conflict_count,
                  (SELECT COUNT(*)::integer
                   FROM catalog_merge_candidate_observations candidate_member
                   WHERE candidate_member.candidate_id = c.candidate_id) AS observation_count,
                  ${catalogIsoUtcTimestamp("c.created_at", "created_at")},
                  ${catalogIsoUtcTimestamp("c.updated_at", "updated_at")},
                  ${catalogIsoUtcTimestamp("c.stale_at", "stale_at")}
           ${cohort}
           ORDER BY (c.status = 'has-conflicts') DESC,
                    CASE WHEN c.status = 'has-conflicts' THEN c.updated_at ELSE COALESCE(c.stale_at, c.updated_at) END ASC,
                    c.candidate_id ASC
           LIMIT $2 OFFSET $3`,
          [window.now, window.limit, window.offset],
        )
      : Promise.resolve({ rows: [] }),
  ]);

  return {
    conflictTotal: count.rows[0]?.conflict_total ?? 0,
    staleTotal: count.rows[0]?.stale_total ?? 0,
    rows: page.rows,
  };
}

/**
 * Every Catalog Merge Candidate id in one scope whose projected status is one of
 * `statuses`, in candidate-id order. Bulk review jobs enumerate their work units
 * from this once at job start and re-check each candidate's aggregate state when
 * the unit runs, so a lagging projection never widens what a unit acts on.
 */
export async function listCatalogMergeCandidateIdsForScope(
  db: PgQueryable,
  params: Readonly<{ scopeRecordId: string; statuses: readonly CatalogMergeCandidateListRow["status"][] }>,
): Promise<string[]> {
  const result = await db.query<{ candidate_id: string }>(
    `SELECT candidate_id
     FROM catalog_merge_candidates
     WHERE scope_record_id = $1
       AND status = ANY($2::text[])
     ORDER BY candidate_id ASC`,
    [params.scopeRecordId, [...params.statuses]],
  );

  return result.rows.map((row) => row.candidate_id);
}

/** Candidate stream ids for the scope records touched by an import. The
 * projection supplies discovery only; callers load each stream authoritatively
 * before reconciling or appending it.
 */
export async function listCatalogMergeCandidateIdsForScopeRecords(
  db: PgQueryable,
  scopeRecordIds: readonly string[],
): Promise<readonly string[]> {
  const ids = [...new Set(scopeRecordIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) {
    return [];
  }
  const result = await db.query<{ candidate_id: string }>(
    `SELECT candidate_id
     FROM catalog_merge_candidates
     WHERE scope_record_id = ANY($1::text[])
     ORDER BY candidate_id ASC`,
    [ids],
  );
  return result.rows.map((row) => row.candidate_id).filter(Boolean);
}

/** Whether any of these scopes still has a Catalog Merge Candidate that conflicts keep from promotion. */
export async function catalogScopesHoldConflictedMergeCandidates(
  db: PgQueryable,
  scopeRecordIds: readonly string[],
): Promise<boolean> {
  if (scopeRecordIds.length === 0) return false;
  const result = await db.query(
    `SELECT 1
     FROM catalog_merge_candidates
     WHERE scope_record_id = ANY($1::text[])
       AND status = 'has-conflicts'
     LIMIT 1`,
    [scopeRecordIds],
  );
  return result.rows.length > 0;
}

/** Which of these scopes still have a Catalog Merge Candidate that conflicts keep from promotion. */
export async function listCatalogScopesHoldingConflictedMergeCandidates(
  db: PgQueryable,
  scopeRecordIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (scopeRecordIds.length === 0) return new Set();
  const result = await db.query<{ scope_record_id: string }>(
    `SELECT DISTINCT scope_record_id
     FROM catalog_merge_candidates
     WHERE scope_record_id = ANY($1::text[])
       AND status = 'has-conflicts'`,
    [scopeRecordIds],
  );
  return new Set(result.rows.map((row) => row.scope_record_id));
}

export async function listSourceObservationsForCandidateMatching(
  db: PgQueryable,
  params: SourceObservationFilterScope = {},
): Promise<readonly SourceObservationListRow[]> {
  const filter = buildSourceObservationFilter(params, {
    includeListFilters: true,
    statuses: CATALOG_MERGE_CANDIDATE_MATCHING_STATUSES,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<SourceObservationListRow>(
    `SELECT ${sourceObservationListColumns}
     FROM catalog_source_observations
     ${where}
     ORDER BY observed_at DESC, observation_id ASC`,
    filter.values,
  );

  return result.rows;
}

export const CATALOG_MERGE_CANDIDATE_MATCHING_STATUSES = ["observed", "changed", "promoted"] as const;

/**
 * Reads the current source rows for an already-membered candidate set. The
 * observation ids are supplied by the event-sourced candidate membership, not
 * by the projection, so an absent row remains an explicit unknown to callers.
 */
export async function listSourceObservationsByIds(
  db: PgQueryable,
  observationIds: readonly string[],
): Promise<readonly SourceObservationListRow[]> {
  const ids = [...new Set(observationIds.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) {
    return [];
  }
  const result = await db.query<SourceObservationListRow>(
    `SELECT ${sourceObservationListColumns}
     FROM catalog_source_observations
     WHERE observation_id = ANY($1::text[])
     ORDER BY observation_id ASC`,
    [ids],
  );
  return result.rows;
}

export async function listSourceObservationIntegrationScopes(
  db: PgQueryable,
  params: Pick<
    SourceObservationFilterScope,
    "provider" | "language" | "productLineId" | "seriesId" | "expansionId" | "setId"
  > = {},
): Promise<SourceObservationIntegrationScopeRow[]> {
  const filter = buildSourceObservationIntegrationScopeSummaryFilter(params);
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<SourceObservationIntegrationScopeRow>(
    `SELECT
       provider_key,
       language_code,
       expansion_id,
       expansion_name,
       series_id,
       series_name,
       product_line_id,
       product_line_name,
       total_observations,
       observed_observations,
       changed_observations,
       promoted_observations,
       rejected_observations,
       ${catalogIsoUtcTimestamp("first_observed_at")},
       ${catalogIsoUtcTimestamp("latest_observed_at")},
       ${catalogIsoUtcTimestamp("latest_source_updated_at")}
     FROM ${sourceObservationIntegrationScopeSummaryTable}
     ${where}
     ORDER BY latest_observed_at DESC, provider_key ASC, language_code ASC`,
    filter.values,
  );

  return result.rows;
}

export async function previewSourceObservationPromotionScope(
  db: PgQueryable,
  params: SourceObservationFilterScope = {},
): Promise<SourceObservationPromotionScopePreview> {
  const scope = normalizeSourceObservationFilterScope(params);
  const eligibleStatuses = reviewableStatusesForScope(scope);
  const eligiblePromise =
    eligibleStatuses.length === 0
      ? Promise.resolve({ count: 0, fingerprint: "" })
      : countAndFingerprintSourceObservations(db, scope, eligibleStatuses);
  const [matched, eligible] = await Promise.all([countSourceObservations(db, scope), eligiblePromise]);

  return {
    matched,
    eligible: eligible.count,
    terminal: Math.max(0, matched - eligible.count),
    scope,
    fingerprint: eligible.fingerprint,
  };
}

export async function previewSourceObservationPromotionIds(
  db: PgQueryable,
  observationIds: readonly string[],
): Promise<SourceObservationPromotionScopePreview> {
  const uniqueIds = [...new Set(observationIds.map((observationId) => observationId.trim()).filter(Boolean))];
  const scope = normalizeSourceObservationFilterScope({});
  if (uniqueIds.length === 0) {
    return {
      matched: 0,
      eligible: 0,
      terminal: 0,
      scope,
      fingerprint: "",
    };
  }

  const result = await db.query<{ matched: string | number; eligible: string | number; fingerprint: string | null }>(
    `SELECT
       COUNT(*)::integer AS matched,
       (COUNT(*) FILTER (WHERE status IN ('observed', 'changed')))::integer AS eligible,
       MD5(COALESCE(STRING_AGG(
         CASE WHEN status IN ('observed', 'changed') THEN observation_id || ':' || source_record_hash END,
         ',' ORDER BY observation_id
       ), '')) AS fingerprint
     FROM catalog_source_observations
     WHERE observation_id = ANY($1)`,
    [uniqueIds],
  );
  const matched = Number(result.rows[0]?.matched ?? 0);
  const eligible = Number(result.rows[0]?.eligible ?? 0);

  return {
    matched,
    eligible,
    terminal: Math.max(0, matched - eligible),
    scope,
    fingerprint: result.rows[0]?.fingerprint ?? "",
  };
}

// Count the observations matching `params` (narrowed further by `statuses` when
// given) together with a content fingerprint over that same set, in one query.
async function countAndFingerprintSourceObservations(
  db: PgQueryable,
  params: SourceObservationFilterScope,
  statuses?: readonly string[],
): Promise<Readonly<{ count: number; fingerprint: string }>> {
  const filter = buildSourceObservationFilter(params, {
    includeListFilters: true,
    statuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<{ count: string | number; fingerprint: string | null }>(
    `SELECT
       COUNT(*)::integer AS count,
       MD5(COALESCE(STRING_AGG(observation_id || ':' || source_record_hash, ',' ORDER BY observation_id), '')) AS fingerprint
     FROM catalog_source_observations ${where}`,
    filter.values,
  );

  return {
    count: Number(result.rows[0]?.count ?? 0),
    fingerprint: result.rows[0]?.fingerprint ?? "",
  };
}

export async function listSourceObservationIdsForPromotion(
  db: PgQueryable,
  params: SourceObservationFilterScope = {},
): Promise<string[]> {
  const scope = normalizeSourceObservationFilterScope(params);
  const eligibleStatuses = reviewableStatusesForScope(scope);
  if (eligibleStatuses.length === 0) {
    return [];
  }

  const filter = buildSourceObservationFilter(scope, {
    includeListFilters: true,
    statuses: eligibleStatuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<{ observation_id: string }>(
    `SELECT observation_id FROM catalog_source_observations ${where} ORDER BY observed_at DESC`,
    filter.values,
  );

  return result.rows.map((row) => row.observation_id);
}

/**
 * Locks, in the caller's transaction, the rows a promotion of `selection`
 * would take (the selected ids, or the scope's eligible rows), so none can
 * change before the admission that checked them commits. As the first
 * statement of a repeatable-read admission it also fixes the snapshot its
 * preview reads; a row changed by a transaction that committed after that
 * snapshot fails the lock with a serialization failure instead.
 */
export async function lockSourceObservationsForPromotion(
  db: PgQueryable,
  selection: Readonly<{ scope: SourceObservationFilterScope } | { observationIds: readonly string[] }>,
): Promise<void> {
  if ("observationIds" in selection) {
    const uniqueIds = [
      ...new Set(selection.observationIds.map((observationId) => observationId.trim()).filter(Boolean)),
    ];
    await db.query(
      `SELECT observation_id FROM catalog_source_observations
       WHERE observation_id = ANY($1)
       ORDER BY observation_id
       FOR SHARE`,
      [uniqueIds],
    );
    return;
  }

  const scope = normalizeSourceObservationFilterScope(selection.scope);
  const eligibleStatuses = reviewableStatusesForScope(scope);
  if (eligibleStatuses.length === 0) {
    return;
  }
  const filter = buildSourceObservationFilter(scope, {
    includeListFilters: true,
    statuses: eligibleStatuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  await db.query(
    `SELECT observation_id FROM catalog_source_observations ${where} ORDER BY observation_id FOR SHARE`,
    filter.values,
  );
}

/**
 * The next bounded page of eligible observation ids for read-only promotion
 * validation, in observation-id order. `after` continues a previous page.
 * Returns one extra id beyond `limit` so callers can disclose continuation
 * without a second count query.
 */
export async function listSourceObservationIdsForPromotionValidation(
  db: PgQueryable,
  selection: Readonly<{ scope: SourceObservationFilterScope } | { observationIds: readonly string[] }>,
  options: Readonly<{ limit: number; after?: string | null }>,
): Promise<string[]> {
  const limit = Math.max(1, Math.floor(options.limit));
  if ("observationIds" in selection) {
    const uniqueIds = [
      ...new Set(selection.observationIds.map((observationId) => observationId.trim()).filter(Boolean)),
    ];
    if (uniqueIds.length === 0) {
      return [];
    }
    const result = await db.query<{ observation_id: string }>(
      `SELECT observation_id
       FROM catalog_source_observations
       WHERE observation_id = ANY($1)
         AND status IN ('observed', 'changed')
         AND ($2::text IS NULL OR observation_id > $2)
       ORDER BY observation_id ASC
       LIMIT $3`,
      [uniqueIds, options.after ?? null, limit + 1],
    );
    return result.rows.map((row) => row.observation_id);
  }

  const scope = normalizeSourceObservationFilterScope(selection.scope);
  const eligibleStatuses = reviewableStatusesForScope(scope);
  if (eligibleStatuses.length === 0) {
    return [];
  }
  const filter = buildSourceObservationFilter(scope, { includeListFilters: true, statuses: eligibleStatuses });
  const values = [...filter.values, options.after ?? null, limit + 1];
  const conditions = [
    ...filter.conditions,
    `($${values.length - 1}::text IS NULL OR observation_id > $${values.length - 1})`,
  ];
  const result = await db.query<{ observation_id: string }>(
    `SELECT observation_id
     FROM catalog_source_observations
     WHERE ${conditions.join(" AND ")}
     ORDER BY observation_id ASC
     LIMIT $${values.length}`,
    values,
  );
  return result.rows.map((row) => row.observation_id);
}

export async function previewSourceObservationReapplyScope(
  db: PgQueryable,
  params: SourceObservationFilterScope = {},
): Promise<SourceObservationReapplyPreview> {
  const scope = normalizeSourceObservationFilterScope(params);
  const impact = await summarizeSourceObservationReplayImpact(db, scope);

  return {
    matched: impact.matchedObservations,
    eligible: impact.eligibleObservations,
    ineligible: impact.blockedObservations,
    scope,
    impact,
  };
}

export async function summarizeSourceObservationReplayImpact(
  db: PgQueryable,
  params: SourceObservationFilterScope = {},
  options: { sampleLimit?: number } = {},
): Promise<SourceObservationReplayImpactSummary> {
  const scope = normalizeSourceObservationFilterScope(params);
  const sampleLimit = normalizeImpactSampleLimit(options.sampleLimit);
  const eligibleStatuses = reapplyStatusesForScope(scope);
  const eligibleCount =
    eligibleStatuses.length === 0 ? Promise.resolve(0) : countSourceObservations(db, scope, eligibleStatuses);
  const [matched, eligible, catalogItems, externalReferences, observations] = await Promise.all([
    countSourceObservations(db, scope),
    eligibleCount,
    listImpactedCatalogItemIds(db, scope, eligibleStatuses, sampleLimit),
    listExternalReferenceImpactSamples(db, scope, eligibleStatuses, sampleLimit),
    listSourceObservationIdsForImpact(db, scope, eligibleStatuses, sampleLimit),
  ]);

  const externalReferenceCount = Number.parseInt(String(externalReferences[0]?.reference_count ?? "0"), 10);

  return {
    matchedObservations: matched,
    eligibleObservations: eligible,
    blockedObservations: Math.max(0, matched - eligible),
    impactedCatalogItemCount: catalogItems.total,
    impactedCatalogItemIds: catalogItems.ids,
    externalReferenceCount,
    externalReferenceSamples: externalReferences.flatMap(toExternalReferenceImpactSample),
    sampleObservationIds: observations,
  };
}

export async function summarizeSourceObservationLifecycleImpact(
  db: PgQueryable,
  input: Readonly<{
    providerKey: string;
    profileVersion: string;
    operation: SourceObservationLifecycleImpactOperation;
    sampleLimit?: number;
  }>,
): Promise<SourceObservationLifecycleImpactSummary> {
  const sampleLimit = normalizeImpactSampleLimit(input.sampleLimit);
  const [counts, catalogItems, externalReferences, observations] = await Promise.all([
    countProfileVersionObservationReferences(db, input.providerKey, input.profileVersion),
    listImpactedCatalogItemIdsForProfileVersion(db, input.providerKey, input.profileVersion, sampleLimit),
    listExternalReferenceImpactSamplesForProfileVersion(db, input.providerKey, input.profileVersion, sampleLimit),
    listObservationIdsForProfileVersionImpact(db, input.providerKey, input.profileVersion, sampleLimit),
  ]);
  const externalReferenceCount = Number.parseInt(String(externalReferences[0]?.reference_count ?? "0"), 10);

  return {
    referencedObservationCount: counts.referenced,
    sourceProfileReferenceCount: counts.source,
    promotionProfileReferenceCount: counts.promotion,
    impactedCatalogItemCount: catalogItems.total,
    impactedCatalogItemIds: catalogItems.ids,
    externalReferenceCount,
    externalReferenceSamples: externalReferences.flatMap(toExternalReferenceImpactSample),
    sampleObservationIds: observations,
  };
}

export async function listSourceObservationIdsForReapply(
  db: PgQueryable,
  params: SourceObservationFilterScope = {},
): Promise<string[]> {
  const scope = normalizeSourceObservationFilterScope(params);
  const eligibleStatuses = reapplyStatusesForScope(scope);
  if (eligibleStatuses.length === 0) {
    return [];
  }

  const filter = buildSourceObservationFilter(scope, {
    includeListFilters: true,
    statuses: eligibleStatuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<{ observation_id: string }>(
    `SELECT observation_id FROM catalog_source_observations ${where} ORDER BY observed_at DESC`,
    filter.values,
  );

  return result.rows.map((row) => row.observation_id);
}

export type SyncRunRecordedObservationRow = Readonly<{
  observation_id: string;
  source_record_hash: string;
  source_updated_at: string | null;
  observed_at: string;
  source_profile_key: string;
  source_profile_version: string;
  source_mapping_fingerprint: string;
  normalized: SourceObservationNormalized;
}>;

/** What one sync run has already recorded from one provider, so an interrupted import can continue. */
export async function listSourceObservationsRecordedBySyncRun(
  db: PgQueryable,
  input: Readonly<{ syncRunId: string; providerKey: string }>,
): Promise<readonly SyncRunRecordedObservationRow[]> {
  const result = await db.query<SyncRunRecordedObservationRow>(
    `SELECT observation_id,
            source_record_hash,
            ${catalogIsoUtcTimestamp("source_updated_at")},
            ${catalogIsoUtcTimestamp("observed_at")},
            source_profile_key,
            source_profile_version,
            source_mapping_fingerprint,
            normalized
       FROM catalog_source_observations
      WHERE sync_run_id = $1
        AND provider_key = $2`,
    [input.syncRunId, input.providerKey],
  );
  return result.rows;
}

export async function getSourceObservationDetail(
  db: PgQueryable,
  observationId: string,
): Promise<SourceObservationDetailRow | null> {
  const result = await db.query<SourceObservationDetailRow>(
    catalogIsoUtcListSql(
      `SELECT * FROM catalog_source_observations WHERE observation_id = $1`,
      "source_updated_at",
      "observed_at",
      "promoted_at",
      "updated_at",
    ),
    [observationId],
  );

  return result.rows[0] ?? null;
}

async function countSourceObservations(
  db: PgQueryable,
  params: SourceObservationFilterScope,
  statuses?: readonly string[],
): Promise<number> {
  const filter = buildSourceObservationFilter(params, {
    includeListFilters: true,
    statuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<{ count: string }>(
    `SELECT COUNT(*) as count FROM catalog_source_observations ${where}`,
    filter.values,
  );

  return Number.parseInt(result.rows[0]?.count ?? "0", 10);
}

type CatalogItemImpactRow = Readonly<{ promoted_catalog_item_id: string; total_count: string | number }>;

type ExternalReferenceImpactRow = Readonly<{
  observation_id: string;
  reference_kind: "catalog-item-reference" | "product-reference";
  provider_key: string | null;
  external_key: string | null;
  catalog_item_id: string | null;
  reference_count: string | number;
}>;

type ProfileReferenceCountRow = Readonly<{
  referenced_count: string | number;
  source_count: string | number;
  promotion_count: string | number;
}>;

async function listImpactedCatalogItemIds(
  db: PgQueryable,
  params: SourceObservationFilterScope,
  statuses: readonly string[],
  sampleLimit: number,
): Promise<Readonly<{ total: number; ids: readonly string[] }>> {
  if (statuses.length === 0) {
    return { total: 0, ids: [] };
  }

  const filter = buildSourceObservationFilter(params, {
    includeListFilters: true,
    statuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<CatalogItemImpactRow>(
    `WITH impacted AS (
       SELECT DISTINCT promoted_catalog_item_id
       FROM catalog_source_observations
       ${where}
       AND promoted_catalog_item_id IS NOT NULL
     )
     SELECT promoted_catalog_item_id,
            COUNT(*) OVER ()::integer AS total_count
     FROM impacted
     ORDER BY promoted_catalog_item_id ASC
     LIMIT ${sampleLimit}`,
    filter.values,
  );

  return {
    total: Number.parseInt(String(result.rows[0]?.total_count ?? result.rows.length), 10),
    ids: result.rows.map((row) => row.promoted_catalog_item_id),
  };
}

async function listImpactedCatalogItemIdsForProfileVersion(
  db: PgQueryable,
  providerKey: string,
  profileVersion: string,
  sampleLimit: number,
): Promise<Readonly<{ total: number; ids: readonly string[] }>> {
  const result = await db.query<CatalogItemImpactRow>(
    `WITH impacted AS (
       SELECT DISTINCT promoted_catalog_item_id
       FROM catalog_source_observations
       WHERE provider_key = $1
         AND (source_profile_version = $2 OR promotion_profile_version = $2)
         AND promoted_catalog_item_id IS NOT NULL
     )
     SELECT promoted_catalog_item_id,
            COUNT(*) OVER ()::integer AS total_count
     FROM impacted
     ORDER BY promoted_catalog_item_id ASC
     LIMIT ${sampleLimit}`,
    [providerKey, profileVersion],
  );

  return {
    total: Number.parseInt(String(result.rows[0]?.total_count ?? result.rows.length), 10),
    ids: result.rows.map((row) => row.promoted_catalog_item_id),
  };
}

async function listExternalReferenceImpactSamples(
  db: PgQueryable,
  params: SourceObservationFilterScope,
  statuses: readonly string[],
  sampleLimit: number,
): Promise<readonly ExternalReferenceImpactRow[]> {
  if (statuses.length === 0) {
    return [];
  }

  const filter = buildSourceObservationFilter(params, {
    includeListFilters: true,
    statuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  return (await db.query<ExternalReferenceImpactRow>(externalReferenceImpactSql(where, sampleLimit), filter.values))
    .rows;
}

async function listExternalReferenceImpactSamplesForProfileVersion(
  db: PgQueryable,
  providerKey: string,
  profileVersion: string,
  sampleLimit: number,
): Promise<readonly ExternalReferenceImpactRow[]> {
  return (
    await db.query<ExternalReferenceImpactRow>(
      externalReferenceImpactSql(
        `WHERE provider_key = $1 AND (source_profile_version = $2 OR promotion_profile_version = $2)`,
        sampleLimit,
      ),
      [providerKey, profileVersion],
    )
  ).rows;
}

async function listSourceObservationIdsForImpact(
  db: PgQueryable,
  params: SourceObservationFilterScope,
  statuses: readonly string[],
  sampleLimit: number,
): Promise<readonly string[]> {
  if (statuses.length === 0) {
    return [];
  }

  const filter = buildSourceObservationFilter(params, {
    includeListFilters: true,
    statuses,
  });
  const where = filter.conditions.length > 0 ? `WHERE ${filter.conditions.join(" AND ")}` : "";
  const result = await db.query<{ observation_id: string }>(
    `SELECT observation_id
     FROM catalog_source_observations
     ${where}
     ORDER BY updated_at DESC, observation_id ASC
     LIMIT ${sampleLimit}`,
    filter.values,
  );

  return result.rows.map((row) => row.observation_id);
}

async function listObservationIdsForProfileVersionImpact(
  db: PgQueryable,
  providerKey: string,
  profileVersion: string,
  sampleLimit: number,
): Promise<readonly string[]> {
  const result = await db.query<{ observation_id: string }>(
    `SELECT observation_id
     FROM catalog_source_observations
     WHERE provider_key = $1
       AND (source_profile_version = $2 OR promotion_profile_version = $2)
     ORDER BY updated_at DESC, observation_id ASC
     LIMIT ${sampleLimit}`,
    [providerKey, profileVersion],
  );

  return result.rows.map((row) => row.observation_id);
}

async function countProfileVersionObservationReferences(
  db: PgQueryable,
  providerKey: string,
  profileVersion: string,
): Promise<Readonly<{ referenced: number; source: number; promotion: number }>> {
  const result = await db.query<ProfileReferenceCountRow>(
    `SELECT COUNT(*)::integer AS referenced_count,
            (COUNT(*) FILTER (WHERE source_profile_version = $2))::integer AS source_count,
            (COUNT(*) FILTER (WHERE promotion_profile_version = $2))::integer AS promotion_count
     FROM catalog_source_observations
     WHERE provider_key = $1
       AND (source_profile_version = $2 OR promotion_profile_version = $2)`,
    [providerKey, profileVersion],
  );
  const row = result.rows[0];

  return {
    referenced: Number.parseInt(String(row?.referenced_count ?? "0"), 10),
    source: Number.parseInt(String(row?.source_count ?? "0"), 10),
    promotion: Number.parseInt(String(row?.promotion_count ?? "0"), 10),
  };
}

function externalReferenceImpactSql(where: string, sampleLimit: number): string {
  return `WITH scoped AS (
      SELECT observation_id,
             promoted_catalog_item_id,
             normalized
      FROM catalog_source_observations
      ${where}
    ),
    external_references AS (
      SELECT observation_id,
             promoted_catalog_item_id,
             'catalog-item-reference'::text AS reference_kind,
             reference->>'providerKey' AS provider_key,
             reference->>'externalKey' AS external_key
      FROM scoped
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(normalized->'externalCatalogItemReferences', '[]'::jsonb)) reference
      UNION ALL
      SELECT observation_id,
             promoted_catalog_item_id,
             'product-reference'::text AS reference_kind,
             reference->>'providerKey' AS provider_key,
             reference->>'externalKey' AS external_key
      FROM scoped
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(normalized->'externalProductReferences', '[]'::jsonb)) reference
      UNION ALL
      SELECT observation_id,
             promoted_catalog_item_id,
             'product-reference'::text AS reference_kind,
             reference->>'providerKey' AS provider_key,
             reference->>'externalKey' AS external_key
      FROM scoped
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(normalized->'skuReferences', '[]'::jsonb)) reference
    )
    SELECT observation_id,
           reference_kind,
           provider_key,
           external_key,
           promoted_catalog_item_id AS catalog_item_id,
           COUNT(*) OVER ()::integer AS reference_count
    FROM external_references
    WHERE provider_key IS NOT NULL
      AND external_key IS NOT NULL
    ORDER BY observation_id ASC, reference_kind ASC, external_key ASC
    LIMIT ${sampleLimit}`;
}

function toExternalReferenceImpactSample(
  row: ExternalReferenceImpactRow,
): readonly SourceObservationExternalReferenceImpactSample[] {
  if (!row.provider_key || !row.external_key) {
    return [];
  }

  return [
    {
      observationId: row.observation_id,
      referenceKind: row.reference_kind,
      providerKey: row.provider_key,
      externalKey: row.external_key,
      catalogItemId: row.catalog_item_id,
    },
  ];
}

function normalizeImpactSampleLimit(value: number | undefined): number {
  if (!Number.isFinite(value)) {
    return 25;
  }

  return Math.min(100, Math.max(1, Math.trunc(value ?? 25)));
}

function buildCatalogMergeCandidateObservationScopeCondition(
  params: CatalogMergeCandidateFilterScope,
  values: unknown[],
): string | null {
  const conditions: string[] = [];

  if (params.provider?.trim()) {
    values.push(params.provider.trim());
    conditions.push(`so.provider_key = $${values.length}`);
  }
  if (params.language?.trim()) {
    values.push(params.language.trim());
    conditions.push(`so.language_code = $${values.length}`);
  }
  if (params.productLineId?.trim()) {
    values.push(params.productLineId.trim());
    conditions.push(`${sourceObservationProductLineIdExpression("so")} = $${values.length}`);
  }
  if (params.productLineName?.trim()) {
    values.push(params.productLineName.trim());
    conditions.push(`${sourceObservationProductLineNameExpression("so")} = $${values.length}`);
  }
  const expansionId = params.expansionId?.trim() || params.setId?.trim();
  if (expansionId) {
    values.push(expansionId);
    conditions.push(
      `((so.normalized->>'setId') = $${values.length} OR (so.normalized->>'expansionId') = $${values.length} OR (so.normalized->>'setName') = $${values.length} OR (so.normalized->>'expansionName') = $${values.length})`,
    );
  }

  if (conditions.length === 0) {
    return null;
  }

  return `EXISTS (
    SELECT 1
    FROM catalog_merge_candidate_observations scoped_mco
    JOIN catalog_source_observations so ON so.observation_id = scoped_mco.observation_id
    WHERE scoped_mco.candidate_id = c.candidate_id
      AND ${conditions.join(" AND ")}
  )`;
}

function buildSourceObservationFilter(
  params: SourceObservationFilterScope,
  options: { includeListFilters: boolean; statuses?: readonly string[] },
): {
  conditions: string[];
  values: unknown[];
} {
  const scope = normalizeSourceObservationFilterScope(params);
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (scope.provider) {
    values.push(scope.provider);
    conditions.push(`provider_key = $${values.length}`);
  }

  if (scope.syncRunId) {
    values.push(scope.syncRunId);
    conditions.push(`sync_run_id = $${values.length}`);
  }

  if (scope.language) {
    values.push(scope.language);
    conditions.push(`language_code = $${values.length}`);
  }

  if (scope.productLineId) {
    values.push(scope.productLineId);
    conditions.push(`${sourceObservationProductLineIdExpression()} = $${values.length}`);
  }

  if (scope.seriesId) {
    values.push(scope.seriesId);
    conditions.push(`normalized->>'seriesId' = $${values.length}`);
  }

  if (scope.expansionId) {
    values.push(scope.expansionId);
    const coordinate = `$${values.length}`;
    conditions.push(
      scope.provider === "tcgdex"
        ? `(${["setId", "expansionId", "setName", "expansionName"].map((key) => `LOWER(normalized->>'${key}') = LOWER(${coordinate})`).join(" OR ")})`
        : `((normalized->>'setId') = ${coordinate} OR (normalized->>'expansionId') = ${coordinate} OR (normalized->>'setName') = ${coordinate})`,
    );
  }

  if (scope.normalizedKind) {
    values.push(scope.normalizedKind);
    conditions.push(`normalized->>'kind' = $${values.length}`);
  }

  if (options.statuses && options.statuses.length > 0) {
    values.push(options.statuses);
    conditions.push(`status = ANY($${values.length}::text[])`);
  } else if (options.includeListFilters && scope.status === "eligible") {
    values.push(["observed", "changed"]);
    conditions.push(`status = ANY($${values.length}::text[])`);
  } else if (options.includeListFilters && scope.status) {
    values.push(scope.status);
    conditions.push(`status = $${values.length}`);
  }

  if (options.includeListFilters && scope.search) {
    values.push(scope.search);
    const param = `$${values.length}`;
    conditions.push(
      `to_tsvector('simple', coalesce(normalized->>'name', '') || ' ' || coalesce(normalized->>'expansionName', normalized->>'setName', '') || ' ' || external_key) @@ plainto_tsquery('simple', ${param})`,
    );
  }

  return { conditions, values };
}

function buildSourceObservationIntegrationScopeSummaryFilter(
  params: Pick<
    SourceObservationFilterScope,
    "provider" | "language" | "productLineId" | "seriesId" | "expansionId" | "setId"
  >,
): {
  conditions: string[];
  values: unknown[];
} {
  const scope = normalizeSourceObservationFilterScope(params);
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (scope.provider) {
    values.push(scope.provider);
    conditions.push(`provider_key = $${values.length}`);
  }

  if (scope.language) {
    values.push(scope.language);
    conditions.push(`language_code = $${values.length}`);
  }

  if (scope.productLineId) {
    values.push(scope.productLineId);
    conditions.push(`product_line_id = $${values.length}`);
  }

  if (scope.seriesId) {
    values.push(scope.seriesId);
    conditions.push(`series_id = $${values.length}`);
  }

  if (scope.expansionId) {
    values.push(scope.expansionId);
    conditions.push(`expansion_id = $${values.length}`);
  }

  return { conditions, values };
}

function normalizeSourceObservationFilterScope(
  params: SourceObservationFilterScope,
): Required<SourceObservationFilterScope> {
  const expansionId = params.expansionId?.trim() || params.setId?.trim() || "";

  return {
    search: params.search?.trim() ?? "",
    status: params.status?.trim() ?? "",
    syncRunId: params.syncRunId?.trim() ?? "",
    provider: params.provider?.trim() ?? "",
    language: params.language?.trim() ?? "",
    productLineId: params.productLineId?.trim() ?? "",
    seriesId: params.seriesId?.trim() ?? "",
    expansionId,
    setId: expansionId,
    normalizedKind: params.normalizedKind?.trim() ?? "",
  };
}

function buildCatalogMergeCandidateFilter(params: CatalogMergeCandidateFilterScope): {
  conditions: string[];
  values: unknown[];
} {
  const conditions: string[] = [];
  const values: unknown[] = [];

  if (params.status?.trim()) {
    values.push(params.status.trim());
    conditions.push(`c.status = $${values.length}`);
  }

  if (params.syncRunId?.trim()) {
    values.push(params.syncRunId.trim());
    conditions.push(`c.sync_run_ids_json ? $${values.length}`);
  }

  if (params.identityFingerprint?.trim()) {
    values.push(params.identityFingerprint.trim());
    conditions.push(`c.identity_fingerprint = $${values.length}`);
  }

  if (params.scopeRecordId?.trim()) {
    values.push(params.scopeRecordId.trim());
    conditions.push(`c.scope_record_id = $${values.length}`);
  }

  if (params.matchedCatalogItemId?.trim()) {
    values.push(params.matchedCatalogItemId.trim());
    conditions.push(`c.matched_catalog_item_id = $${values.length}`);
  }

  return { conditions, values };
}

function reviewableStatusesForScope(scope: SourceObservationFilterScope): readonly string[] {
  if (!scope.status || scope.status === "eligible") {
    return ["observed", "changed"];
  }

  return scope.status === "observed" || scope.status === "changed" || scope.status === "promoted" ? [scope.status] : [];
}

function reapplyStatusesForScope(scope: SourceObservationFilterScope): readonly string[] {
  if (!scope.status) {
    return ["promoted"];
  }

  return scope.status === "promoted" ? ["promoted"] : [];
}
