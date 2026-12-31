import type { BcSchemaMigration, BcSchemaMigrationClient } from "@chase-sets/bounded-context-module";
import { providerSendSchemaSql } from "./provider-send-schema";
import { durableJobSchemaMigrations, durableJobSchemaSql } from "@chase-sets/platform-runtime/durable-job-store";
import { durableJobWorkUnitSchemaSql } from "@chase-sets/platform-runtime/durable-job-work-units";
import {
  sourceObservationExpansionIdExpression,
  sourceObservationIntegrationScopeSummarySelectSql,
  sourceObservationIntegrationScopeSummaryTable,
  sourceObservationProductLineIdExpression,
  sourceObservationSeriesIdExpression,
  rebuildSourceObservationIntegrationScopeSummaries,
} from "./integration-scope-summary";
import { repairLegacyYgojsonSetNormalizedObservation } from "./projection";
import { MTGJSON_SET_SUMMARY_FIELDS } from "../domain/mtgjson-set-summary";

const catalogSourceObservationIntegrationScopeSummaryBackfillSql = `INSERT INTO ${sourceObservationIntegrationScopeSummaryTable} (
  provider_key,
  language_code,
  product_line_id,
  product_line_name,
  series_id,
  series_name,
  expansion_id,
  expansion_name,
  total_observations,
  observed_observations,
  changed_observations,
  promoted_observations,
  rejected_observations,
  first_observed_at,
  latest_observed_at,
  latest_source_updated_at,
  updated_at
)
SELECT
  ${sourceObservationIntegrationScopeSummarySelectSql()},
  COUNT(*)::integer AS total_observations,
  (COUNT(*) FILTER (WHERE status = 'observed'))::integer AS observed_observations,
  (COUNT(*) FILTER (WHERE status = 'changed'))::integer AS changed_observations,
  (COUNT(*) FILTER (WHERE status = 'promoted'))::integer AS promoted_observations,
  (COUNT(*) FILTER (WHERE status = 'rejected'))::integer AS rejected_observations,
  MIN(observed_at) AS first_observed_at,
  MAX(observed_at) AS latest_observed_at,
  MAX(source_updated_at) AS latest_source_updated_at,
  now() AS updated_at
FROM catalog_source_observations
GROUP BY
  provider_key,
  language_code,
  coalesce(${sourceObservationProductLineIdExpression()}, ''),
  ${sourceObservationSeriesIdExpression()},
  ${sourceObservationExpansionIdExpression()}
ON CONFLICT (provider_key, language_code, product_line_id, series_id, expansion_id) DO UPDATE SET
  product_line_name = EXCLUDED.product_line_name,
  series_name = EXCLUDED.series_name,
  expansion_name = EXCLUDED.expansion_name,
  total_observations = EXCLUDED.total_observations,
  observed_observations = EXCLUDED.observed_observations,
  changed_observations = EXCLUDED.changed_observations,
  promoted_observations = EXCLUDED.promoted_observations,
  rejected_observations = EXCLUDED.rejected_observations,
  first_observed_at = EXCLUDED.first_observed_at,
  latest_observed_at = EXCLUDED.latest_observed_at,
  latest_source_updated_at = EXCLUDED.latest_source_updated_at,
  updated_at = EXCLUDED.updated_at;`;

const catalogSourceObservationRequiredSourceProfileColumnsSql = `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'catalog_source_observations_source_profile_required'
      AND conrelid = 'catalog_source_observations'::regclass
  ) THEN
    ALTER TABLE catalog_source_observations
      ADD CONSTRAINT catalog_source_observations_source_profile_required
      CHECK (
        source_profile_key IS NOT NULL
        AND source_profile_version IS NOT NULL
        AND source_mapping_fingerprint IS NOT NULL
      ) NOT VALID;
  END IF;
END $$;

ALTER TABLE catalog_source_observations
  VALIDATE CONSTRAINT catalog_source_observations_source_profile_required;

ALTER TABLE catalog_source_observations
  ALTER COLUMN source_profile_key DROP DEFAULT,
  ALTER COLUMN source_profile_key SET NOT NULL,
  ALTER COLUMN source_profile_version DROP DEFAULT,
  ALTER COLUMN source_profile_version SET NOT NULL,
  ALTER COLUMN source_mapping_fingerprint DROP DEFAULT,
  ALTER COLUMN source_mapping_fingerprint SET NOT NULL;`;

const catalogProviderIntegrationProfileVersionsActiveIndexReshapeSql = `ALTER TABLE catalog_provider_integration_profile_versions
  DROP COLUMN IF EXISTS compatibility_mode,
  ADD COLUMN IF NOT EXISTS ingestion_unit_key text NULL,
  ADD COLUMN IF NOT EXISTS migration_evidence_json jsonb NULL,
  ADD COLUMN IF NOT EXISTS authoring_audit_json jsonb NULL;

DROP INDEX IF EXISTS catalog_provider_integration_profile_versions_active_idx;`;

const catalogProviderIntegrationProfileVersionsActiveIndexSql = `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS catalog_provider_integration_profile_versions_active_idx
  ON catalog_provider_integration_profile_versions (provider_key, ingestion_unit_key)
  WHERE active = true AND lifecycle = 'active';`;

const catalogProviderOptionQueryCacheProfileBackfillSql = `UPDATE catalog_provider_option_query_cache
  SET profile_key = COALESCE(profile_key, ''),
      ingestion_unit_key = COALESCE(ingestion_unit_key, '')
  WHERE profile_key IS NULL OR ingestion_unit_key IS NULL;`;

const catalogProviderOptionQueryCacheCardCountColumnsSql = `ALTER TABLE catalog_provider_option_query_cache
  ADD COLUMN IF NOT EXISTS total_count integer NULL,
  ADD COLUMN IF NOT EXISTS page_size integer NULL;`;

const catalogProviderOptionQueryCacheRequiredProfileColumnsSql = `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'catalog_provider_option_query_cache_profile_required'
      AND conrelid = 'catalog_provider_option_query_cache'::regclass
  ) THEN
    ALTER TABLE catalog_provider_option_query_cache
      ADD CONSTRAINT catalog_provider_option_query_cache_profile_required
      CHECK (profile_key IS NOT NULL AND ingestion_unit_key IS NOT NULL) NOT VALID;
  END IF;
END $$;

ALTER TABLE catalog_provider_option_query_cache
  VALIDATE CONSTRAINT catalog_provider_option_query_cache_profile_required;

ALTER TABLE catalog_provider_option_query_cache
  ALTER COLUMN profile_key SET DEFAULT '',
  ALTER COLUMN profile_key SET NOT NULL,
  ALTER COLUMN ingestion_unit_key SET DEFAULT '',
  ALTER COLUMN ingestion_unit_key SET NOT NULL;`;

const catalogProviderOptionQueryCacheLookupIndexReshapeSql =
  "DROP INDEX IF EXISTS catalog_provider_option_query_cache_lookup_idx;";

const catalogProviderOptionQueryCacheLookupIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_provider_option_query_cache_lookup_idx
  ON catalog_provider_option_query_cache (
    provider_key,
    profile_key,
    profile_version,
    ingestion_unit_key,
    query_kind,
    language_code,
    parent_value
  );`;

async function repairLegacyYgojsonSetRows(db: BcSchemaMigrationClient): Promise<void> {
  const result = await db.query<{
    provider_key: string;
    language_code: string;
    product_line_id: string;
    series_id: string;
    expansion_id: string;
    normalized: unknown;
  }>(
    `SELECT provider_key,
            language_code,
            coalesce(${sourceObservationProductLineIdExpression()}, '') AS product_line_id,
            ${sourceObservationSeriesIdExpression()} AS series_id,
            ${sourceObservationExpansionIdExpression()} AS expansion_id,
            normalized
       FROM catalog_source_observations
      WHERE provider_key = 'ygojson'
        AND normalized->>'kind' = 'yugioh-set-reference'
        AND coalesce(normalized->>'setId', '') = ''
        AND coalesce(normalized->>'ygojsonId', '') <> ''`,
  );
  const keys = result.rows.flatMap((row) => {
    const normalized = typeof row.normalized === "string" ? JSON.parse(row.normalized) : row.normalized;
    const repaired = repairLegacyYgojsonSetNormalizedObservation("ygojson", normalized as never) as Record<
      string,
      unknown
    >;
    const expansionId = typeof repaired.setId === "string" ? repaired.setId : row.expansion_id;
    return [
      {
        providerKey: row.provider_key,
        languageCode: row.language_code,
        productLineId: row.product_line_id,
        seriesId: row.series_id,
        expansionId: row.expansion_id,
      },
      {
        providerKey: row.provider_key,
        languageCode: row.language_code,
        productLineId: row.product_line_id,
        seriesId: row.series_id,
        expansionId,
      },
    ];
  });
  await db.query(
    `UPDATE catalog_source_observations
        SET normalized = jsonb_set(normalized, '{setId}', normalized->'ygojsonId', true)
      WHERE provider_key = 'ygojson'
        AND normalized->>'kind' = 'yugioh-set-reference'
        AND coalesce(normalized->>'setId', '') = ''
        AND coalesce(normalized->>'ygojsonId', '') <> ''`,
  );
  await rebuildSourceObservationIntegrationScopeSummaries(db, keys, new Date().toISOString());
}

// MTGJSON observations recorded before the adapter kept only the set's identity
// carry the whole set file (about 2.7 MB per card for Time Spiral). Keep the same
// allowlisted set fields the adapter and projection now keep. Scope summaries do
// not read these fields, so they need no rebuild.
async function trimLegacyMtgjsonSetPayloadRows(db: BcSchemaMigrationClient): Promise<void> {
  await db.query(
    `UPDATE catalog_source_observations AS observation
        SET source_payload = jsonb_set(
              observation.source_payload,
              '{set}',
              (SELECT coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
                 FROM jsonb_each(observation.source_payload->'set') AS field(key, value)
                WHERE field.key = ANY($1::text[]))
            )
      WHERE observation.provider_key = 'mtgjson'
        AND jsonb_typeof(observation.source_payload->'set') = 'object'
        AND EXISTS (
              SELECT 1
                FROM jsonb_object_keys(observation.source_payload->'set') AS field(key)
               WHERE NOT (field.key = ANY($1::text[]))
            )`,
    [[...MTGJSON_SET_SUMMARY_FIELDS]],
  );
}

// The stream version the projection last applied to a candidate (`catalog.merge-candidate-<id>`):
// the version an update or split names as the one the operator saw. Rows written before the
// column existed take their stream's current version.
const catalogMergeCandidateStreamVersionColumnSql = `ALTER TABLE catalog_merge_candidates
  ADD COLUMN IF NOT EXISTS last_stream_version bigint NOT NULL DEFAULT 0;`;

const catalogMergeCandidateStreamVersionBackfillSql = `UPDATE catalog_merge_candidates AS c
   SET last_stream_version = s.current_version
  FROM event_store_streams AS s
 WHERE s.stream_id = 'catalog.merge-candidate-' || c.candidate_id
   AND c.last_stream_version = 0;`;

// A candidate's completed application (`catalog.merge-candidate.promotion-applied`):
// the Catalog Item it produced. Rows projected before the columns existed take it
// from their own stream. A stream records at most one application; should it
// ever hold more, the latest one wins, as it would on replay.
const catalogMergeCandidateApplicationColumnsSql = `ALTER TABLE catalog_merge_candidates
  ADD COLUMN IF NOT EXISTS applied_catalog_item_id text NULL,
  ADD COLUMN IF NOT EXISTS applied_mode text NULL,
  ADD COLUMN IF NOT EXISTS application_approval_version bigint NULL,
  ADD COLUMN IF NOT EXISTS application_plan_fingerprint text NULL;`;

const catalogMergeCandidateApplicationBackfillSql = `UPDATE catalog_merge_candidates AS c
   SET applied_catalog_item_id = e.payload->>'catalogItemId',
       applied_mode = e.payload->>'appliedMode',
       application_approval_version = (e.payload->>'approvalVersion')::bigint,
       application_plan_fingerprint = e.payload->>'planFingerprint'
  FROM (SELECT DISTINCT ON (stream_id) stream_id, payload
          FROM event_store_events
         WHERE event_type = 'catalog.merge-candidate.promotion-applied'
         ORDER BY stream_id, stream_version DESC) AS e
 WHERE e.stream_id = 'catalog.merge-candidate-' || c.candidate_id
   AND c.applied_catalog_item_id IS NULL;`;

const catalogMergeCandidateScopeIdentityV2WipeSql = `DELETE FROM catalog_merge_candidate_observations;
DELETE FROM catalog_merge_candidates;
DELETE FROM event_store_streams
  WHERE stream_id LIKE 'catalog.merge-candidate-%' ESCAPE '\\';`;

const catalogMergeCandidateScopeIdentityV2RequiredSql = `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'catalog_merge_candidates_scope_record_required'
      AND conrelid = 'catalog_merge_candidates'::regclass
  ) THEN
    ALTER TABLE catalog_merge_candidates
      ADD CONSTRAINT catalog_merge_candidates_scope_record_required
      CHECK (scope_record_id IS NOT NULL) NOT VALID;
  END IF;
END $$;

ALTER TABLE catalog_merge_candidates
  VALIDATE CONSTRAINT catalog_merge_candidates_scope_record_required;

ALTER TABLE catalog_merge_candidates
  ALTER COLUMN scope_record_id SET NOT NULL;`;

const catalogMergeCandidateScopeIdentityV2ForeignKeySql = `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'catalog_merge_candidates_scope_record_fk'
      AND conrelid = 'catalog_merge_candidates'::regclass
  ) THEN
    ALTER TABLE catalog_merge_candidates
      ADD CONSTRAINT catalog_merge_candidates_scope_record_fk
      FOREIGN KEY (scope_record_id)
      REFERENCES catalog_scope_records (scope_record_id)
      NOT VALID;
  END IF;
END $$;

ALTER TABLE catalog_merge_candidates
  VALIDATE CONSTRAINT catalog_merge_candidates_scope_record_fk;`;

const catalogMergeCandidateScopeIdentityV2IndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_merge_candidates_scope_record_idx
  ON catalog_merge_candidates (scope_record_id, status, updated_at DESC);`;

export const catalogProviderIntegrationProfileVersionsTableSql = `CREATE TABLE IF NOT EXISTS catalog_provider_integration_profile_versions (
  provider_key text NOT NULL,
  profile_key text NOT NULL,
  profile_version text NOT NULL,
  ingestion_unit_key text NOT NULL,
  lifecycle text NOT NULL,
  active boolean NOT NULL DEFAULT false,
  profile_json jsonb NOT NULL,
  source_contract_json jsonb NOT NULL,
  fixture_contract_json jsonb NOT NULL,
  retirement_plan_json jsonb NULL,
  executable_mapping_contract_json jsonb NULL,
  migration_evidence_json jsonb NULL,
  authoring_audit_json jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz NULL,
  deprecated_at timestamptz NULL,
  retired_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_key, profile_key, profile_version),
  CONSTRAINT catalog_provider_profile_lifecycle_check
    CHECK (lifecycle IN ('draft', 'test', 'active', 'deprecated', 'retired'))
);`;

export const catalogSourceObservationSchemaSql = `${providerSendSchemaSql.join("\n")}
CREATE TABLE IF NOT EXISTS catalog_source_observations (
  observation_id text PRIMARY KEY,
  sync_run_id text NULL,
  provider_key text NOT NULL,
  external_key text NOT NULL,
  source_url text NOT NULL,
  language_code text NOT NULL,
  source_record_hash text NOT NULL,
  source_updated_at timestamptz NULL,
  observed_at timestamptz NOT NULL,
  source_profile_key text NOT NULL,
  source_profile_version text NOT NULL,
  source_mapping_fingerprint text NOT NULL,
  normalized jsonb NOT NULL,
  source_payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'observed',
  status_reason text NULL,
  promoted_catalog_item_id text NULL,
  promoted_reference_record_id text NULL,
  promoted_at timestamptz NULL,
  promotion_profile_key text NULL,
  promotion_profile_version text NULL,
  promotion_plan_fingerprint text NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_key, language_code, external_key)
);

CREATE UNLOGGED TABLE IF NOT EXISTS catalog_source_observation_payload_assemblies (
  observation_id text PRIMARY KEY,
  source_record_hash text NOT NULL,
  record_event_type text NOT NULL,
  record_data jsonb NOT NULL,
  expected_chunk_count integer NOT NULL CHECK (expected_chunk_count > 0),
  encoded_chunks jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL
);

CREATE UNLOGGED TABLE IF NOT EXISTS catalog_source_observation_normalized_evidence_assemblies (
  observation_id text PRIMARY KEY,
  source_record_hash text NOT NULL,
  record_event_type text NOT NULL,
  record_data jsonb NOT NULL,
  expected_chunk_count integer NOT NULL CHECK (expected_chunk_count > 0),
  encoded_chunks jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL
);

ALTER TABLE catalog_source_observations
  ADD COLUMN IF NOT EXISTS sync_run_id text NULL,
  ADD COLUMN IF NOT EXISTS source_profile_key text,
  ADD COLUMN IF NOT EXISTS source_profile_version text,
  ADD COLUMN IF NOT EXISTS source_mapping_fingerprint text,
  ADD COLUMN IF NOT EXISTS promoted_reference_record_id text NULL,
  ADD COLUMN IF NOT EXISTS promotion_profile_key text NULL,
  ADD COLUMN IF NOT EXISTS promotion_profile_version text NULL,
  ADD COLUMN IF NOT EXISTS promotion_plan_fingerprint text NULL;

CREATE INDEX IF NOT EXISTS catalog_source_observations_provider_idx
  ON catalog_source_observations (provider_key, language_code);
CREATE INDEX IF NOT EXISTS catalog_source_observations_status_idx
  ON catalog_source_observations (status);
CREATE INDEX IF NOT EXISTS catalog_source_observations_observed_at_idx
  ON catalog_source_observations (observed_at DESC, observation_id ASC);
CREATE INDEX IF NOT EXISTS catalog_source_observations_name_idx
  ON catalog_source_observations USING gin (
    to_tsvector(
      'simple',
      coalesce(normalized->>'name', '') || ' ' || coalesce(normalized->>'expansionName', normalized->>'setName', '') || ' ' || external_key
    )
  );

CREATE TABLE IF NOT EXISTS ${sourceObservationIntegrationScopeSummaryTable} (
  provider_key text NOT NULL,
  language_code text NOT NULL,
  product_line_id text NOT NULL,
  product_line_name text NOT NULL DEFAULT '',
  series_id text NOT NULL,
  series_name text NOT NULL DEFAULT '',
  expansion_id text NOT NULL,
  expansion_name text NOT NULL DEFAULT '',
  total_observations integer NOT NULL DEFAULT 0,
  observed_observations integer NOT NULL DEFAULT 0,
  changed_observations integer NOT NULL DEFAULT 0,
  promoted_observations integer NOT NULL DEFAULT 0,
  rejected_observations integer NOT NULL DEFAULT 0,
  first_observed_at timestamptz NOT NULL,
  latest_observed_at timestamptz NOT NULL,
  latest_source_updated_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_key, language_code, product_line_id, series_id, expansion_id)
);

CREATE TABLE IF NOT EXISTS catalog_merge_candidates (
  candidate_id text PRIMARY KEY,
  scope_record_id text NOT NULL,
  identity_fingerprint text NOT NULL,
  sync_run_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL,
  status_reason text NULL,
  identity_json jsonb NOT NULL,
  matched_catalog_item_id text NULL,
  matched_product_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_catalog_item_facts_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  proposed_external_catalog_item_references_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  proposed_external_product_references_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  conflicts_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  warnings_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  field_provenance_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  promotion_intent text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  stale_at timestamptz NULL,
  last_stream_version bigint NOT NULL DEFAULT 0,
  applied_catalog_item_id text NULL,
  applied_mode text NULL,
  application_approval_version bigint NULL,
  application_plan_fingerprint text NULL,
  CONSTRAINT catalog_merge_candidates_status_check
    CHECK (status IN ('ready', 'has-conflicts', 'stale', 'deferred', 'rejected', 'promoted')),
  CONSTRAINT catalog_merge_candidates_promotion_intent_check
    CHECK (promotion_intent IN ('create-catalog-item', 'update-catalog-item', 'link-existing-catalog-item'))
);

ALTER TABLE catalog_merge_candidates
  ADD COLUMN IF NOT EXISTS scope_record_id text NULL,
  ADD COLUMN IF NOT EXISTS identity_fingerprint text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sync_run_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ready',
  ADD COLUMN IF NOT EXISTS status_reason text NULL,
  ADD COLUMN IF NOT EXISTS identity_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS matched_catalog_item_id text NULL,
  ADD COLUMN IF NOT EXISTS matched_product_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS proposed_catalog_item_facts_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS proposed_external_catalog_item_references_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS proposed_external_product_references_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS conflicts_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS warnings_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS field_provenance_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS promotion_intent text NOT NULL DEFAULT 'create-catalog-item',
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS stale_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_stream_version bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS applied_catalog_item_id text NULL,
  ADD COLUMN IF NOT EXISTS applied_mode text NULL,
  ADD COLUMN IF NOT EXISTS application_approval_version bigint NULL,
  ADD COLUMN IF NOT EXISTS application_plan_fingerprint text NULL;

ALTER TABLE catalog_merge_candidates
  ALTER COLUMN identity_fingerprint DROP DEFAULT,
  ALTER COLUMN status DROP DEFAULT,
  ALTER COLUMN identity_json DROP DEFAULT,
  ALTER COLUMN promotion_intent DROP DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'catalog_merge_candidates_status_check'
  ) THEN
    ALTER TABLE catalog_merge_candidates
      ADD CONSTRAINT catalog_merge_candidates_status_check
      CHECK (status IN ('ready', 'has-conflicts', 'stale', 'deferred', 'rejected', 'promoted')) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'catalog_merge_candidates_promotion_intent_check'
  ) THEN
    ALTER TABLE catalog_merge_candidates
      ADD CONSTRAINT catalog_merge_candidates_promotion_intent_check
      CHECK (promotion_intent IN ('create-catalog-item', 'update-catalog-item', 'link-existing-catalog-item')) NOT VALID;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS catalog_merge_candidate_observations (
  candidate_id text NOT NULL,
  observation_id text NOT NULL,
  sync_run_id text NULL,
  provider_key text NOT NULL,
  external_key text NOT NULL,
  source_record_hash text NOT NULL,
  source_profile_key text NOT NULL,
  source_profile_version text NOT NULL,
  source_mapping_fingerprint text NOT NULL,
  observed_at timestamptz NOT NULL,
  added_at timestamptz NOT NULL,
  PRIMARY KEY (candidate_id, observation_id),
  CONSTRAINT catalog_merge_candidate_observations_candidate_fk
    FOREIGN KEY (candidate_id)
    REFERENCES catalog_merge_candidates (candidate_id)
    ON DELETE CASCADE
);

ALTER TABLE catalog_merge_candidate_observations
  ADD COLUMN IF NOT EXISTS sync_run_id text NULL,
  ADD COLUMN IF NOT EXISTS provider_key text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS external_key text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_record_hash text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_profile_key text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_profile_version text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS source_mapping_fingerprint text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS observed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS added_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE catalog_merge_candidate_observations
  ALTER COLUMN provider_key DROP DEFAULT,
  ALTER COLUMN external_key DROP DEFAULT,
  ALTER COLUMN source_record_hash DROP DEFAULT,
  ALTER COLUMN source_profile_key DROP DEFAULT,
  ALTER COLUMN source_profile_version DROP DEFAULT,
  ALTER COLUMN source_mapping_fingerprint DROP DEFAULT,
  ALTER COLUMN observed_at DROP DEFAULT,
  ALTER COLUMN added_at DROP DEFAULT;

CREATE INDEX IF NOT EXISTS catalog_merge_candidates_sync_run_ids_idx
  ON catalog_merge_candidates USING gin (sync_run_ids_json);
CREATE INDEX IF NOT EXISTS catalog_merge_candidate_observations_observation_idx
  ON catalog_merge_candidate_observations (observation_id);

${catalogProviderIntegrationProfileVersionsTableSql}

ALTER TABLE catalog_provider_integration_profile_versions
  ADD COLUMN IF NOT EXISTS ingestion_unit_key text NULL,
  ADD COLUMN IF NOT EXISTS migration_evidence_json jsonb NULL,
  ADD COLUMN IF NOT EXISTS authoring_audit_json jsonb NULL;

CREATE INDEX IF NOT EXISTS catalog_provider_integration_profile_versions_provider_idx
  ON catalog_provider_integration_profile_versions (provider_key, profile_version DESC);

CREATE TABLE IF NOT EXISTS catalog_provider_profile_version_sections (
  provider_key text NOT NULL,
  profile_key text NOT NULL,
  profile_version text NOT NULL,
  section_key text NOT NULL,
  ingestion_unit_key text NOT NULL,
  editable boolean NOT NULL,
  validation_status text NOT NULL,
  section_fingerprint text NOT NULL,
  section_json jsonb NOT NULL,
  last_edited_at timestamptz NULL,
  last_edited_by_user_id text NULL,
  last_edited_for_account_id text NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_key, profile_key, profile_version, section_key),
  CONSTRAINT catalog_provider_profile_sections_validation_status_check
    CHECK (validation_status IN ('valid', 'invalid')),
  CONSTRAINT catalog_provider_profile_sections_version_fk
    FOREIGN KEY (provider_key, profile_key, profile_version)
    REFERENCES catalog_provider_integration_profile_versions (provider_key, profile_key, profile_version)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS catalog_provider_profile_version_sections_provider_idx
  ON catalog_provider_profile_version_sections (provider_key, profile_version, section_key);

CREATE INDEX IF NOT EXISTS catalog_provider_profile_version_sections_ingestion_unit_idx
  ON catalog_provider_profile_version_sections (ingestion_unit_key, validation_status);

CREATE TABLE IF NOT EXISTS catalog_provider_profile_version_section_diagnostics (
  provider_key text NOT NULL,
  profile_key text NOT NULL,
  profile_version text NOT NULL,
  section_key text NOT NULL,
  diagnostic_index integer NOT NULL,
  path text NOT NULL,
  severity text NOT NULL,
  code text NOT NULL,
  diagnostic_text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_key, profile_key, profile_version, section_key, diagnostic_index),
  CONSTRAINT catalog_provider_profile_section_diagnostics_severity_check
    CHECK (severity IN ('error', 'warning')),
  CONSTRAINT catalog_provider_profile_section_diagnostics_section_fk
    FOREIGN KEY (provider_key, profile_key, profile_version, section_key)
    REFERENCES catalog_provider_profile_version_sections (provider_key, profile_key, profile_version, section_key)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS catalog_provider_profile_version_section_diagnostics_lookup_idx
  ON catalog_provider_profile_version_section_diagnostics (
    provider_key,
    profile_version,
    section_key,
    severity
  );

CREATE TABLE IF NOT EXISTS catalog_tcgplayer_automation_domain_rate_limits (
  domain_key text PRIMARY KEY,
  request_delay_ms integer NOT NULL,
  learned_min_delay_ms integer NOT NULL,
  min_request_delay_ms integer NOT NULL DEFAULT 0,
  max_request_delay_ms integer NOT NULL DEFAULT 10000,
  max_concurrent_requests integer NOT NULL DEFAULT 2,
  cooldown_until timestamptz NULL,
  last_request_started_at timestamptz NULL,
  shared_success_streak integer NOT NULL DEFAULT 0,
  epoch bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE catalog_tcgplayer_automation_domain_rate_limits
  ADD COLUMN IF NOT EXISTS min_request_delay_ms integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_request_delay_ms integer NOT NULL DEFAULT 10000,
  ADD COLUMN IF NOT EXISTS max_concurrent_requests integer NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS cooldown_until timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_request_started_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS shared_success_streak integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS epoch bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS catalog_tcgplayer_automation_domain_rate_limit_leases (
  lease_id text PRIMARY KEY,
  domain_key text NOT NULL REFERENCES catalog_tcgplayer_automation_domain_rate_limits(domain_key) ON DELETE CASCADE,
  owner_id text NOT NULL,
  acquired_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS catalog_tcgplayer_automation_domain_rate_limit_leases_live_idx
  ON catalog_tcgplayer_automation_domain_rate_limit_leases (domain_key, expires_at);

CREATE TABLE IF NOT EXISTS catalog_provider_option_query_cache (
  cache_key text PRIMARY KEY,
  provider_key text NOT NULL,
  profile_key text NOT NULL DEFAULT '',
  profile_version text NOT NULL,
  ingestion_unit_key text NOT NULL DEFAULT '',
  query_kind text NOT NULL,
  language_code text NOT NULL,
  parent_value text NOT NULL,
  items_json jsonb NOT NULL,
  item_count integer NOT NULL,
  total_count integer NULL,
  page_size integer NULL,
  fetched_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  stale_until timestamptz NOT NULL,
  diagnostic_code text NULL,
  diagnostic_text text NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE catalog_provider_option_query_cache
  ADD COLUMN IF NOT EXISTS profile_key text DEFAULT '',
  ADD COLUMN IF NOT EXISTS ingestion_unit_key text DEFAULT '';

ALTER TABLE catalog_provider_option_query_cache
  ADD COLUMN IF NOT EXISTS total_count integer NULL,
  ADD COLUMN IF NOT EXISTS page_size integer NULL;

ALTER TABLE catalog_provider_option_query_cache
  ALTER COLUMN profile_key SET DEFAULT '',
  ALTER COLUMN ingestion_unit_key SET DEFAULT '';

CREATE INDEX IF NOT EXISTS catalog_provider_option_query_cache_stale_until_idx
  ON catalog_provider_option_query_cache (stale_until);

${durableJobSchemaSql({
  jobsTable: "catalog_source_observation_bulk_review_jobs",
  eventsTable: "catalog_source_observation_bulk_review_job_events",
  notifyChannel: "catalog_source_observation_durable_job_events",
  includeBootReshapes: false,
})}

${durableJobWorkUnitSchemaSql({
  jobsTable: "catalog_source_observation_bulk_review_jobs",
  workUnitsTable: "catalog_source_observation_bulk_review_work_units",
})}

${durableJobSchemaSql({
  jobsTable: "catalog_source_observation_integration_durable_jobs",
  eventsTable: "catalog_source_observation_integration_job_events",
  notifyChannel: "catalog_source_observation_durable_job_events",
  includeBootReshapes: false,
})}

${durableJobWorkUnitSchemaSql({
  jobsTable: "catalog_source_observation_integration_durable_jobs",
  workUnitsTable: "catalog_source_observation_integration_work_units",
})}
`;

export const catalogSourceObservationSchemaMigrations: readonly BcSchemaMigration[] = [
  ...durableJobSchemaMigrations({
    jobsTable: "catalog_source_observation_bulk_review_jobs",
  }),
  ...durableJobSchemaMigrations({
    jobsTable: "catalog_source_observation_integration_durable_jobs",
  }),
  {
    migrationId: "20260703_catalog_source_observation_required_source_profile_columns",
    description: "Enforce required Source Observation source-profile columns outside boot schema.",
    statements: ["SET LOCAL lock_timeout = '5s';", catalogSourceObservationRequiredSourceProfileColumnsSql],
  },
  {
    migrationId: "20260703_catalog_source_observation_integration_scope_summaries",
    description: "Backfill source-observation integration scope summaries and create landing-query indexes.",
    statements: [
      catalogSourceObservationIntegrationScopeSummaryBackfillSql,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_source_observation_integration_scope_summaries_lookup_idx
  ON ${sourceObservationIntegrationScopeSummaryTable} (
    provider_key,
    language_code,
    product_line_id,
    series_id,
    expansion_id,
    latest_observed_at DESC
  );`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_source_observation_integration_scope_summaries_latest_idx
  ON ${sourceObservationIntegrationScopeSummaryTable} (latest_observed_at DESC, provider_key, language_code);`,
    ],
  },
  {
    migrationId: "20260703_catalog_provider_profile_active_index_scope",
    description: "Reshape active provider-profile index to include ingestion-unit scope.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      catalogProviderIntegrationProfileVersionsActiveIndexReshapeSql,
      catalogProviderIntegrationProfileVersionsActiveIndexSql,
    ],
  },
  {
    migrationId: "20260703_catalog_provider_option_query_cache_profile_lookup",
    description: "Backfill option-query cache profile scope and reshape lookup index.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      catalogProviderOptionQueryCacheProfileBackfillSql,
      catalogProviderOptionQueryCacheRequiredProfileColumnsSql,
      catalogProviderOptionQueryCacheLookupIndexReshapeSql,
      catalogProviderOptionQueryCacheLookupIndexSql,
    ],
  },
  {
    migrationId: "20261001_catalog_provider_option_query_cache_card_count",
    description: "Retain validated Scrydex count pagination on the existing option-query cache row.",
    statements: ["SET LOCAL lock_timeout = '5s';", catalogProviderOptionQueryCacheCardCountColumnsSql],
  },
  {
    migrationId: "20260713_catalog_source_observation_compatibility_indexes",
    description: "Create indexes for compatibility columns outside repeatable boot schema.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_source_observations_sync_run_idx
  ON catalog_source_observations (sync_run_id, observed_at DESC)
  WHERE sync_run_id IS NOT NULL;`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_source_observations_source_profile_idx
  ON catalog_source_observations (provider_key, source_profile_version);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_source_observations_promotion_profile_idx
  ON catalog_source_observations (provider_key, promotion_profile_version)
  WHERE promotion_profile_version IS NOT NULL;`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_merge_candidates_status_idx
  ON catalog_merge_candidates (status, updated_at DESC);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_merge_candidates_updated_idx
  ON catalog_merge_candidates (updated_at DESC, candidate_id ASC);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_merge_candidates_identity_fingerprint_idx
  ON catalog_merge_candidates (identity_fingerprint);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_merge_candidates_matched_catalog_item_idx
  ON catalog_merge_candidates (matched_catalog_item_id)
  WHERE matched_catalog_item_id IS NOT NULL;`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_merge_candidate_observations_sync_run_idx
  ON catalog_merge_candidate_observations (sync_run_id, candidate_id)
  WHERE sync_run_id IS NOT NULL;`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_merge_candidate_observations_provider_idx
  ON catalog_merge_candidate_observations (provider_key, source_profile_version);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_provider_integration_profile_versions_unit_idx
  ON catalog_provider_integration_profile_versions (provider_key, ingestion_unit_key, profile_version DESC);`,
    ],
  },
  {
    migrationId: "20260713_catalog_merge_candidate_scope_identity_v2",
    description:
      "Wipe pre-launch Merge Candidate v1 streams and projections, then enforce canonical scope-record identity.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      "ALTER TABLE catalog_merge_candidates ADD COLUMN IF NOT EXISTS scope_record_id text NULL;",
      catalogMergeCandidateScopeIdentityV2WipeSql,
      catalogMergeCandidateScopeIdentityV2RequiredSql,
      catalogMergeCandidateScopeIdentityV2ForeignKeySql,
      catalogMergeCandidateScopeIdentityV2IndexSql,
    ],
  },
  {
    migrationId: "20261001_catalog_tcgplayer_shared_domain_budget",
    description:
      "Fence process-local TCGplayer limiter SQL and add shared Postgres admission, leases, cooldown and atomic learning.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      `DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'catalog_tcgplayer_automation_domain_rate_limits'
       AND column_name = 'request_delay_ms'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'catalog_tcgplayer_automation_domain_rate_limits'
       AND column_name = 'effective_request_delay_ms'
  ) THEN
    ALTER TABLE catalog_tcgplayer_automation_domain_rate_limits
      RENAME COLUMN request_delay_ms TO effective_request_delay_ms;
    ALTER TABLE catalog_tcgplayer_automation_domain_rate_limits
      RENAME COLUMN learned_min_delay_ms TO effective_learned_min_delay_ms;
  END IF;
END $$;`,
      `ALTER TABLE catalog_tcgplayer_automation_domain_rate_limits
        ADD COLUMN IF NOT EXISTS min_request_delay_ms integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS max_request_delay_ms integer NOT NULL DEFAULT 10000,
        ADD COLUMN IF NOT EXISTS max_concurrent_requests integer NOT NULL DEFAULT 2,
        ADD COLUMN IF NOT EXISTS cooldown_until timestamptz NULL,
        ADD COLUMN IF NOT EXISTS last_request_started_at timestamptz NULL,
        ADD COLUMN IF NOT EXISTS shared_success_streak integer NOT NULL DEFAULT 0,
        ADD COLUMN IF NOT EXISTS epoch bigint NOT NULL DEFAULT 0;`,
      `CREATE TABLE IF NOT EXISTS catalog_tcgplayer_automation_domain_rate_limit_leases (
  lease_id text PRIMARY KEY,
  domain_key text NOT NULL REFERENCES catalog_tcgplayer_automation_domain_rate_limits(domain_key) ON DELETE CASCADE,
  owner_id text NOT NULL,
  acquired_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS catalog_tcgplayer_automation_domain_rate_limit_leases_live_idx
  ON catalog_tcgplayer_automation_domain_rate_limit_leases (domain_key, expires_at);`,
      `INSERT INTO catalog_tcgplayer_automation_domain_rate_limits
        (domain_key, effective_request_delay_ms, effective_learned_min_delay_ms, min_request_delay_ms,
         max_request_delay_ms, max_concurrent_requests)
      VALUES
        ('mpSearchApi', 200, 200, 200, 30000, 2),
        ('mpApi', 10000, 10000, 10000, 30000, 2),
        ('infiniteApi', 200, 200, 200, 30000, 2),
        ('mpGateway', 200, 200, 200, 30000, 2)
      ON CONFLICT (domain_key) DO NOTHING;`,
    ],
  },
  {
    migrationId: "20261002_catalog_provider_send_window",
    description: "Install retained Catalog staging provider-send authority, quotas, attempts and job bindings.",
    statements: [...providerSendSchemaSql],
  },
  {
    migrationId: "20261025_catalog_repair_ygojson_set_scope_keys",
    description: "Derive canonical YGOJSON set IDs in legacy observations and rebuild affected summaries.",
    dataStep: repairLegacyYgojsonSetRows,
    emptyDatabaseStatements: [],
    statements: [],
  },
  {
    migrationId: "20261106_catalog_merge_candidate_stream_version",
    description: "Record each Catalog Merge Candidate's stream version so an edit or split can name the one it saw.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      catalogMergeCandidateStreamVersionColumnSql,
      catalogMergeCandidateStreamVersionBackfillSql,
    ],
  },
  {
    migrationId: "20261219_catalog_trim_mtgjson_set_payloads",
    description:
      "Keep only the set's identity in MTGJSON Source Observation payloads recorded with the whole set file.",
    dataStep: trimLegacyMtgjsonSetPayloadRows,
    emptyDatabaseStatements: [],
    statements: [],
  },
  {
    migrationId: "20261220_catalog_merge_candidate_promotion_application",
    description:
      "Record each Catalog Merge Candidate's completed application so readers never depend on age-swept bulk job records.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      catalogMergeCandidateApplicationColumnsSql,
      catalogMergeCandidateApplicationBackfillSql,
    ],
  },
  {
    // The two migrations of July 2026 that add this key run before this one, also on a fresh database.
    migrationId: "20261223_catalog_merge_candidate_scope_record_key",
    description:
      "Drop the Merge Candidates' foreign key to Scope Records, which another projection group writes, so each group can rebuild its own table.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      "ALTER TABLE catalog_merge_candidates DROP CONSTRAINT IF EXISTS catalog_merge_candidates_scope_record_fk;",
    ],
  },
  {
    // Every observation write counts its scope again. Without this index that reads each observation of the
    // provider and language, so replaying the observations takes longer the more there are. A concurrent build that
    // is cut short leaves an invalid index, so a retried migration drops it and builds again.
    migrationId: "20261223_catalog_source_observation_integration_scope_index",
    description: "Index Source Observations by the integration scope their summary counts.",
    statements: [
      "SET lock_timeout = '5s';",
      "DROP INDEX CONCURRENTLY IF EXISTS catalog_source_observations_integration_scope_idx;",
      `CREATE INDEX CONCURRENTLY catalog_source_observations_integration_scope_idx
  ON catalog_source_observations (
    provider_key,
    language_code,
    (coalesce(${sourceObservationProductLineIdExpression()}, '')),
    (${sourceObservationSeriesIdExpression()}),
    (${sourceObservationExpansionIdExpression()})
  );`,
    ],
  },
];
