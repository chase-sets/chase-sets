//! The incumbent's statements, in its order of columns and clauses. The tests
//! compare each with the TypeScript source, its helpers expanded.

macro_rules! product_line_id {
    () => {
        "coalesce(source_payload->>'productLineId', source_payload->'detail'->>'productLineId', normalized->>'productLineId', normalized->'mergeIdentity'->>'productLineId')"
    };
}
macro_rules! product_line_name {
    () => {
        "coalesce(source_payload->>'productLineName', source_payload->'detail'->>'productLineName', normalized->>'productLineName', normalized->'mergeIdentity'->>'productLineName')"
    };
}
macro_rules! series_id {
    () => {
        "coalesce(normalized->>'seriesId', '')"
    };
}
macro_rules! series_name {
    () => {
        "coalesce(normalized->>'seriesName', '')"
    };
}
macro_rules! expansion_id {
    () => {
        "coalesce(normalized->>'expansionId', normalized->>'setId', normalized->>'setName', '')"
    };
}
macro_rules! expansion_name {
    () => {
        "coalesce(normalized->>'expansionName', normalized->>'setName', '')"
    };
}

/// `readSourceObservationIntegrationScopeKey`.
pub const SCOPE_KEY_SQL: &str = concat!(
    "SELECT provider_key,
            language_code,
            coalesce(",
    product_line_id!(),
    ", '') AS product_line_id,
            ",
    series_id!(),
    " AS series_id,
            ",
    expansion_id!(),
    " AS expansion_id
     FROM catalog_source_observations
     WHERE observation_id = $1"
);

/// `rebuildSourceObservationIntegrationScopeSummary`'s two statements.
pub const DELETE_SUMMARY_SQL: &str =
    "DELETE FROM catalog_source_observation_integration_scope_summaries
     WHERE provider_key = $1
       AND language_code = $2
       AND product_line_id = $3
       AND series_id = $4
       AND expansion_id = $5";
pub const SUMMARY_SQL: &str = concat!(
    "INSERT INTO catalog_source_observation_integration_scope_summaries (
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
       provider_key,
       language_code,
       coalesce(",
    product_line_id!(),
    ", '') AS product_line_id,
       max(coalesce(",
    product_line_name!(),
    ", '')) AS product_line_name,
       ",
    series_id!(),
    " AS series_id,
       max(",
    series_name!(),
    ") AS series_name,
       ",
    expansion_id!(),
    " AS expansion_id,
       max(",
    expansion_name!(),
    ") AS expansion_name,
       COUNT(*)::integer AS total_observations,
       (COUNT(*) FILTER (WHERE status = 'observed'))::integer AS observed_observations,
       (COUNT(*) FILTER (WHERE status = 'changed'))::integer AS changed_observations,
       (COUNT(*) FILTER (WHERE status = 'promoted'))::integer AS promoted_observations,
       (COUNT(*) FILTER (WHERE status = 'rejected'))::integer AS rejected_observations,
       MIN(observed_at) AS first_observed_at,
       MAX(observed_at) AS latest_observed_at,
       MAX(source_updated_at) AS latest_source_updated_at,
       $6::timestamptz AS updated_at
     FROM catalog_source_observations
     WHERE provider_key = $1
       AND language_code = $2
       AND coalesce(",
    product_line_id!(),
    ", '') = $3
       AND ",
    series_id!(),
    " = $4
       AND ",
    expansion_id!(),
    " = $5
     GROUP BY
       provider_key,
       language_code,
       coalesce(",
    product_line_id!(),
    ", ''),
       ",
    series_id!(),
    ",
       ",
    expansion_id!(),
    "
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
       updated_at = EXCLUDED.updated_at"
);

/// `upsertObservation`, whose conflict clause writes the promotion state only
/// for some facts.
macro_rules! observation {
    ($promotion:literal) => {
        concat!(
            "INSERT INTO catalog_source_observations (
       observation_id,
       sync_run_id,
       provider_key,
       external_key,
       source_url,
       language_code,
       source_record_hash,
       source_updated_at,
       observed_at,
       source_profile_key,
       source_profile_version,
       source_mapping_fingerprint,
       normalized,
       source_payload,
       status,
       status_reason,
       promoted_catalog_item_id,
       promoted_reference_record_id,
       promoted_at,
       promotion_profile_key,
       promotion_profile_version,
       promotion_plan_fingerprint,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
     ON CONFLICT (observation_id) DO UPDATE SET
       sync_run_id = EXCLUDED.sync_run_id,
       provider_key = EXCLUDED.provider_key,
       external_key = EXCLUDED.external_key,
       source_url = EXCLUDED.source_url,
       language_code = EXCLUDED.language_code,
       source_record_hash = EXCLUDED.source_record_hash,
       source_updated_at = EXCLUDED.source_updated_at,
       observed_at = EXCLUDED.observed_at,
       source_profile_key = EXCLUDED.source_profile_key,
       source_profile_version = EXCLUDED.source_profile_version,
       source_mapping_fingerprint = EXCLUDED.source_mapping_fingerprint,
       normalized = EXCLUDED.normalized,
       source_payload = EXCLUDED.source_payload,
       status = EXCLUDED.status,
       status_reason = EXCLUDED.status_reason,
       ",
            $promotion,
            "
       updated_at = EXCLUDED.updated_at"
        )
    };
}
/// For a changed fact.
pub const OBSERVATION_SQL: &str = observation!("");
/// For recorded and refreshed facts.
pub const OBSERVATION_AND_PROMOTION_SQL: &str = observation!(
    "promoted_catalog_item_id = EXCLUDED.promoted_catalog_item_id,
           promoted_reference_record_id = EXCLUDED.promoted_reference_record_id,
           promoted_at = EXCLUDED.promoted_at,
           promotion_profile_key = EXCLUDED.promotion_profile_key,
           promotion_profile_version = EXCLUDED.promotion_profile_version,
           promotion_plan_fingerprint = EXCLUDED.promotion_plan_fingerprint,"
);

pub const PROMOTED_SQL: &str = "UPDATE catalog_source_observations
             SET status = 'promoted',
                 promoted_catalog_item_id = $2,
                 promoted_reference_record_id = NULL,
                 promoted_at = $3,
                 status_reason = NULL,
                 promotion_profile_key = $4,
                 promotion_profile_version = $5,
                 promotion_plan_fingerprint = $6,
                 updated_at = $7
             WHERE observation_id = $1";
pub const REFERENCE_PROMOTED_SQL: &str = "UPDATE catalog_source_observations
             SET status = 'promoted',
                 promoted_catalog_item_id = NULL,
                 promoted_reference_record_id = $2,
                 promoted_at = $3,
                 status_reason = NULL,
                 promotion_profile_key = $4,
                 promotion_profile_version = $5,
                 promotion_plan_fingerprint = $6,
                 updated_at = $7
             WHERE observation_id = $1";
pub const PLAN_SQL: &str = "UPDATE catalog_source_observations
         SET promoted_catalog_item_id = $2,
             promoted_reference_record_id = NULL,
             promotion_profile_key = $3,
             promotion_profile_version = $4,
             promotion_plan_fingerprint = $5,
             updated_at = $6
         WHERE observation_id = $1";
pub const REFERENCE_PLAN_SQL: &str = "UPDATE catalog_source_observations
         SET promoted_catalog_item_id = NULL,
             promoted_reference_record_id = $2,
             promotion_profile_key = $3,
             promotion_profile_version = $4,
             promotion_plan_fingerprint = $5,
             updated_at = $6
         WHERE observation_id = $1";
pub const REJECTED_SQL: &str = "UPDATE catalog_source_observations
             SET status = 'rejected',
                 status_reason = $2,
                 updated_at = $3
             WHERE observation_id = $1";
pub const DEFERRED_SQL: &str = "UPDATE catalog_source_observations
             SET status = $2,
                 status_reason = $3,
                 updated_at = $4
             WHERE observation_id = $1";

/// One assembly table's statements: the header, a chunk, the read of the
/// other half and the final delete.
macro_rules! assembly {
    ($table:literal, $header:ident, $chunk:ident, $read:ident, $delete:ident) => {
        pub const $header: &str = concat!(
            "INSERT INTO ",
            $table,
            " (
       observation_id,
       source_record_hash,
       record_event_type,
       record_data,
       expected_chunk_count,
       encoded_chunks,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, $6)
       ON CONFLICT (observation_id) DO UPDATE SET
       source_record_hash = EXCLUDED.source_record_hash,
       record_event_type = EXCLUDED.record_event_type,
       record_data = EXCLUDED.record_data,
       expected_chunk_count = EXCLUDED.expected_chunk_count,
       encoded_chunks = '[]'::jsonb,
       updated_at = EXCLUDED.updated_at"
        );
        /// With the two jsonb columns read as text.
        pub const $chunk: &str = concat!(
            "UPDATE ",
            $table,
            "
       SET encoded_chunks = encoded_chunks || jsonb_build_array($5::text),
           updated_at = $6
     WHERE observation_id = $1
       AND source_record_hash = $2
       AND jsonb_array_length(encoded_chunks) = $3
       AND expected_chunk_count = $4
     RETURNING record_event_type, record_data::text, encoded_chunks::text"
        );
        /// Only the column the incumbent uses, as text.
        pub const $read: &str = concat!(
            "SELECT encoded_chunks::text
       FROM ",
            $table,
            "
      WHERE observation_id = $1"
        );
        pub const $delete: &str = concat!("DELETE FROM ", $table, " WHERE observation_id = $1");
    };
}
assembly!(
    "catalog_source_observation_payload_assemblies",
    PAYLOAD_HEADER_SQL,
    PAYLOAD_CHUNK_SQL,
    PAYLOAD_READ_SQL,
    PAYLOAD_DELETE_SQL
);
assembly!(
    "catalog_source_observation_normalized_evidence_assemblies",
    EVIDENCE_HEADER_SQL,
    EVIDENCE_CHUNK_SQL,
    EVIDENCE_READ_SQL,
    EVIDENCE_DELETE_SQL
);

/// `upsertCandidate`.
pub const CANDIDATE_SQL: &str = "INSERT INTO catalog_merge_candidates (
       candidate_id,
       scope_record_id,
       identity_fingerprint,
       sync_run_ids_json,
       status,
       status_reason,
       identity_json,
       matched_catalog_item_id,
       matched_product_ids_json,
       proposed_catalog_item_facts_json,
       proposed_external_catalog_item_references_json,
       proposed_external_product_references_json,
       conflicts_json,
       warnings_json,
       field_provenance_json,
       promotion_intent,
       created_at,
       updated_at,
       stale_at,
       last_stream_version
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, COALESCE($17::timestamptz, now()), $18, $19, COALESCE($20::bigint, 0))
     ON CONFLICT (candidate_id) DO UPDATE SET
       scope_record_id = EXCLUDED.scope_record_id,
       identity_fingerprint = EXCLUDED.identity_fingerprint,
       sync_run_ids_json = EXCLUDED.sync_run_ids_json,
       status = EXCLUDED.status,
       status_reason = EXCLUDED.status_reason,
       identity_json = EXCLUDED.identity_json,
       matched_catalog_item_id = EXCLUDED.matched_catalog_item_id,
       matched_product_ids_json = EXCLUDED.matched_product_ids_json,
       proposed_catalog_item_facts_json = EXCLUDED.proposed_catalog_item_facts_json,
       proposed_external_catalog_item_references_json = EXCLUDED.proposed_external_catalog_item_references_json,
       proposed_external_product_references_json = EXCLUDED.proposed_external_product_references_json,
       conflicts_json = EXCLUDED.conflicts_json,
       warnings_json = EXCLUDED.warnings_json,
       field_provenance_json = EXCLUDED.field_provenance_json,
       promotion_intent = EXCLUDED.promotion_intent,
       updated_at = EXCLUDED.updated_at,
       stale_at = EXCLUDED.stale_at,
       last_stream_version = COALESCE($20::bigint, catalog_merge_candidates.last_stream_version)";
/// `replaceCandidateMembership`'s delete.
pub const DELETE_MEMBERS_SQL: &str =
    "DELETE FROM catalog_merge_candidate_observations WHERE candidate_id = $1";
pub const DELETE_MEMBER_SQL: &str = "DELETE FROM catalog_merge_candidate_observations
         WHERE candidate_id = $1
           AND observation_id = $2";
/// `upsertCandidateMember`.
pub const MEMBER_SQL: &str = "INSERT INTO catalog_merge_candidate_observations (
       candidate_id,
       observation_id,
       sync_run_id,
       provider_key,
       external_key,
       source_record_hash,
       source_profile_key,
       source_profile_version,
       source_mapping_fingerprint,
       observed_at,
       added_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (candidate_id, observation_id) DO UPDATE SET
       sync_run_id = EXCLUDED.sync_run_id,
       provider_key = EXCLUDED.provider_key,
       external_key = EXCLUDED.external_key,
       source_record_hash = EXCLUDED.source_record_hash,
       source_profile_key = EXCLUDED.source_profile_key,
       source_profile_version = EXCLUDED.source_profile_version,
       source_mapping_fingerprint = EXCLUDED.source_mapping_fingerprint,
       observed_at = EXCLUDED.observed_at,
       added_at = EXCLUDED.added_at";
/// The stale mark, whose text the incumbent repeats in
/// `markCandidateMembershipChanged`.
pub const STALE_SQL: &str = "UPDATE catalog_merge_candidates
     SET status = 'stale',
         status_reason = $2,
         stale_at = $3,
         updated_at = $4,
         last_stream_version = $5
     WHERE candidate_id = $1";
/// `updateCandidateReviewStatus`.
pub const REVIEW_SQL: &str = "UPDATE catalog_merge_candidates
     SET status = $2,
         status_reason = $3,
         stale_at = NULL,
         updated_at = $4,
         last_stream_version = $5
     WHERE candidate_id = $1";
pub const APPLIED_SQL: &str = "UPDATE catalog_merge_candidates
         SET applied_catalog_item_id = $2,
             applied_mode = $3,
             application_approval_version = $4,
             application_plan_fingerprint = $5
         WHERE candidate_id = $1";
