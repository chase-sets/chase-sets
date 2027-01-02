//! The statements. Those copied from the incumbent are its text exactly (see
//! the tests). The reads below them select the incumbent's rows with their
//! jsonb and time columns as text, which this port parses and renders as
//! node-postgres and JavaScript do.

/// The created handler's parent row; the item projection fills it in.
pub const PARENT_SQL: &str = r#"INSERT INTO catalog_items (
       catalog_item_id,
       language_code,
       title_i18n,
       title,
       subtitle_i18n,
       subtitle,
       description_i18n,
       description,
       status,
       updated_at,
       source_stream_version
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10)
     ON CONFLICT (catalog_item_id) DO NOTHING"#;
/// `refreshCatalogAdminCatalogItemPagesForItems`' page versions.
pub const PAGE_VERSIONS_SQL: &str = r#"
    SELECT catalog_item_id, source_stream_version
    FROM catalog_admin_catalog_item_list_pages
    WHERE catalog_item_id = ANY($1)
    UNION ALL
    SELECT catalog_item_id, source_stream_version
    FROM catalog_admin_catalog_item_detail_pages
    WHERE catalog_item_id = ANY($1)
  "#;
/// The pages of items with no row.
pub const DELETE_LIST_PAGES_SQL: &str =
    r#"DELETE FROM catalog_admin_catalog_item_list_pages WHERE catalog_item_id = ANY($1)"#;
/// See `DELETE_LIST_PAGES_SQL`.
pub const DELETE_DETAIL_PAGES_SQL: &str =
    r#"DELETE FROM catalog_admin_catalog_item_detail_pages WHERE catalog_item_id = ANY($1)"#;
/// A removed draft's pages.
pub const REMOVE_LIST_PAGE_SQL: &str =
    r#"DELETE FROM catalog_admin_catalog_item_list_pages WHERE catalog_item_id = $1"#;
/// See `REMOVE_LIST_PAGE_SQL`.
pub const REMOVE_DETAIL_PAGE_SQL: &str =
    r#"DELETE FROM catalog_admin_catalog_item_detail_pages WHERE catalog_item_id = $1"#;
/// `upsertCatalogAdminCatalogItemListPages`.
pub const LIST_UPSERT_SQL: &str = r#"INSERT INTO catalog_admin_catalog_item_list_pages (
      catalog_item_id,
      language_code,
      title_i18n,
      title,
      subtitle_i18n,
      subtitle,
      display_template_key,
      display_identity_hash,
      display_identity_resolved_at,
      blueprint_id,
      blueprint,
      status,
      tags,
      updated_at,
      source_stream_version
    )
    SELECT
      input.catalog_item_id,
      input.language_code,
      input.title_i18n::jsonb,
      input.title,
      input.subtitle_i18n::jsonb,
      input.subtitle,
      input.display_template_key,
      input.display_identity_hash,
      input.display_identity_resolved_at,
      input.blueprint_id,
      input.blueprint::jsonb,
      input.status,
      input.tags::jsonb,
      input.updated_at,
      input.source_stream_version
    FROM unnest(
      $1::text[],
      $2::text[],
      $3::text[],
      $4::text[],
      $5::text[],
      $6::text[],
      $7::text[],
      $8::text[],
      $9::timestamptz[],
      $10::text[],
      $11::text[],
      $12::text[],
      $13::text[],
      $14::timestamptz[],
      $15::bigint[]
    ) AS input(
      catalog_item_id,
      language_code,
      title_i18n,
      title,
      subtitle_i18n,
      subtitle,
      display_template_key,
      display_identity_hash,
      display_identity_resolved_at,
      blueprint_id,
      blueprint,
      status,
      tags,
      updated_at,
      source_stream_version
    )
    ON CONFLICT (catalog_item_id) DO UPDATE SET
      language_code = EXCLUDED.language_code,
      title_i18n = EXCLUDED.title_i18n,
      title = EXCLUDED.title,
      subtitle_i18n = EXCLUDED.subtitle_i18n,
      subtitle = EXCLUDED.subtitle,
      display_template_key = EXCLUDED.display_template_key,
      display_identity_hash = EXCLUDED.display_identity_hash,
      display_identity_resolved_at = EXCLUDED.display_identity_resolved_at,
      blueprint_id = EXCLUDED.blueprint_id,
      blueprint = EXCLUDED.blueprint,
      status = EXCLUDED.status,
      tags = EXCLUDED.tags,
      updated_at = EXCLUDED.updated_at,
      source_stream_version = EXCLUDED.source_stream_version
    WHERE catalog_admin_catalog_item_list_pages.source_stream_version <= EXCLUDED.source_stream_version"#;
/// `upsertCatalogAdminCatalogItemDetailPages`.
pub const DETAIL_UPSERT_SQL: &str = r#"INSERT INTO catalog_admin_catalog_item_detail_pages (
      catalog_item_id,
      language_code,
      title_i18n,
      title,
      subtitle_i18n,
      subtitle,
      display_template_key,
      display_identity_hash,
      display_identity_resolved_at,
      description_i18n,
      description,
      blueprint_id,
      blueprint,
      status,
      field_values,
      categories,
      external_catalog_item_references,
      external_product_references,
      tags,
      image_urls,
      product_asset_sets,
      image_fallback,
      updated_at,
      source_stream_version
    )
    SELECT
      input.catalog_item_id,
      input.language_code,
      input.title_i18n::jsonb,
      input.title,
      input.subtitle_i18n::jsonb,
      input.subtitle,
      input.display_template_key,
      input.display_identity_hash,
      input.display_identity_resolved_at,
      input.description_i18n::jsonb,
      input.description,
      input.blueprint_id,
      input.blueprint::jsonb,
      input.status,
      input.field_values::jsonb,
      input.categories::jsonb,
      input.external_catalog_item_references::jsonb,
      input.external_product_references::jsonb,
      input.tags::jsonb,
      input.image_urls::jsonb,
      input.product_asset_sets::jsonb,
      input.image_fallback::jsonb,
      input.updated_at,
      input.source_stream_version
    FROM unnest(
      $1::text[],
      $2::text[],
      $3::text[],
      $4::text[],
      $5::text[],
      $6::text[],
      $7::text[],
      $8::text[],
      $9::timestamptz[],
      $10::text[],
      $11::text[],
      $12::text[],
      $13::text[],
      $14::text[],
      $15::text[],
      $16::text[],
      $17::text[],
      $18::text[],
      $19::text[],
      $20::text[],
      $21::text[],
      $22::text[],
      $23::timestamptz[],
      $24::bigint[]
    ) AS input(
      catalog_item_id,
      language_code,
      title_i18n,
      title,
      subtitle_i18n,
      subtitle,
      display_template_key,
      display_identity_hash,
      display_identity_resolved_at,
      description_i18n,
      description,
      blueprint_id,
      blueprint,
      status,
      field_values,
      categories,
      external_catalog_item_references,
      external_product_references,
      tags,
      image_urls,
      product_asset_sets,
      image_fallback,
      updated_at,
      source_stream_version
    )
    ON CONFLICT (catalog_item_id) DO UPDATE SET
      language_code = EXCLUDED.language_code,
      title_i18n = EXCLUDED.title_i18n,
      title = EXCLUDED.title,
      subtitle_i18n = EXCLUDED.subtitle_i18n,
      subtitle = EXCLUDED.subtitle,
      display_template_key = EXCLUDED.display_template_key,
      display_identity_hash = EXCLUDED.display_identity_hash,
      display_identity_resolved_at = EXCLUDED.display_identity_resolved_at,
      description_i18n = EXCLUDED.description_i18n,
      description = EXCLUDED.description,
      blueprint_id = EXCLUDED.blueprint_id,
      blueprint = EXCLUDED.blueprint,
      status = EXCLUDED.status,
      field_values = EXCLUDED.field_values,
      categories = EXCLUDED.categories,
      external_catalog_item_references = EXCLUDED.external_catalog_item_references,
      external_product_references = EXCLUDED.external_product_references,
      tags = EXCLUDED.tags,
      image_urls = EXCLUDED.image_urls,
      product_asset_sets = EXCLUDED.product_asset_sets,
      image_fallback = EXCLUDED.image_fallback,
      updated_at = EXCLUDED.updated_at,
      source_stream_version = EXCLUDED.source_stream_version
    WHERE catalog_admin_catalog_item_detail_pages.source_stream_version <= EXCLUDED.source_stream_version"#;
/// `findCatalogItemIdsByField`.
pub const BY_FIELD_SQL: &str = r#"SELECT catalog_item_id FROM catalog_items WHERE field_values @> $1::jsonb
       AND catalog_item_id IN (SELECT catalog_item_id FROM catalog_admin_catalog_item_list_pages)"#;
/// `findCatalogItemIdsByBlueprint`.
pub const BY_BLUEPRINT_SQL: &str = r#"SELECT catalog_item_id FROM catalog_items WHERE blueprint_id = $1
       AND catalog_item_id IN (SELECT catalog_item_id FROM catalog_admin_catalog_item_list_pages)"#;
/// `findCatalogItemIdsByCategory`.
pub const BY_CATEGORY_SQL: &str = r#"SELECT catalog_item_id FROM catalog_items WHERE category_ids @> $1::jsonb
       AND catalog_item_id IN (SELECT catalog_item_id FROM catalog_admin_catalog_item_list_pages)"#;
/// `findCatalogItemIdsByReferenceRecords`.
pub const BY_REFERENCES_SQL: &str = r#"WITH reference_frontier AS (
       SELECT reference_record_id, ordinal
       FROM unnest($1::text[]) WITH ORDINALITY AS input(reference_record_id, ordinal)
     ),
     matched_items AS (
       SELECT item.catalog_item_id, MIN(reference_frontier.ordinal) AS reference_ordinal
       FROM catalog_items AS item
       CROSS JOIN LATERAL jsonb_array_elements(item.field_values) AS field_value
       JOIN reference_frontier
         ON field_value->'value'->>'referenceId' = reference_frontier.reference_record_id
         OR field_value->'value'->>'reference_record_id' = reference_frontier.reference_record_id
       WHERE item.catalog_item_id IN (SELECT catalog_item_id FROM catalog_admin_catalog_item_list_pages)
       GROUP BY item.catalog_item_id
     )
     SELECT catalog_item_id
     FROM matched_items
     ORDER BY reference_ordinal ASC, catalog_item_id ASC"#;
/// `findReferenceRecordIdsByRelatedReferences`.
pub const RELATED_REFERENCES_SQL: &str = r#"WITH reference_frontier AS (
       SELECT reference_record_id, ordinal
       FROM unnest($1::text[]) WITH ORDINALITY AS input(reference_record_id, ordinal)
     ),
     matched_records AS (
       SELECT record.reference_record_id, MIN(reference_frontier.ordinal) AS reference_ordinal
       FROM catalog_reference_records AS record
       CROSS JOIN LATERAL jsonb_array_elements(record.relationships) AS relationship
       JOIN reference_frontier
         ON relationship->>'referenceId' = reference_frontier.reference_record_id
       GROUP BY record.reference_record_id
     )
     SELECT reference_record_id
     FROM matched_records
     ORDER BY reference_ordinal ASC, reference_record_id ASC"#;
/// `enqueueCatalogItemDisplayIdentityRecomputeWork`.
pub const ENQUEUE_SQL: &str = r#"INSERT INTO catalog_item_display_identity_recompute_work AS work (
       catalog_item_id,
       reason,
       source_event_type,
       source_stream_id,
       source_recorded_at,
       status,
       attempts,
       last_error,
       available_at,
       updated_at,
       completed_at
     )
     SELECT item_id, $2, $3, $4, $5, 'pending', 0, NULL, now() + interval '2 minutes', now(), NULL
     FROM unnest($1::text[]) AS item_id
     ON CONFLICT (catalog_item_id) DO UPDATE SET
       reason = EXCLUDED.reason,
       source_event_type = EXCLUDED.source_event_type,
       source_stream_id = EXCLUDED.source_stream_id,
       source_recorded_at = EXCLUDED.source_recorded_at,
       status = 'pending',
       attempts = CASE WHEN work.status = 'completed' THEN 0 ELSE work.attempts END,
       last_error = CASE WHEN work.status = 'completed' THEN NULL ELSE work.last_error END,
       available_at = CASE
         WHEN work.status = 'completed' THEN EXCLUDED.available_at
         ELSE GREATEST(
           LEAST(EXCLUDED.available_at, work.created_at + interval '15 minutes'),
           CASE WHEN work.last_error IS NOT NULL THEN LEAST(work.available_at, now() + interval '15 minutes') END
         )
       END,
       created_at = CASE WHEN work.status = 'completed' THEN now() ELSE work.created_at END,
       updated_at = now(),
       completed_at = NULL"#;
/// `enqueueAllCatalogItemDisplayIdentityRecomputeWork`'s items.
pub const ALL_ITEMS_SQL: &str =
    r#"SELECT catalog_item_id FROM catalog_items ORDER BY catalog_item_id ASC"#;
/// `enqueueDisplayTemplateTargetRecomputeWork`'s items, of some Blueprints.
pub const ITEMS_OF_BLUEPRINTS_SQL: &str = r#"SELECT catalog_item_id FROM catalog_items WHERE blueprint_id = ANY($1::text[]) ORDER BY catalog_item_id ASC"#;
/// `enqueueDisplayTemplateEventRecomputeWork`'s targets, the latest first.
pub const TEMPLATE_TARGETS_SQL: &str = r#"SELECT payload->'target'->>'kind' AS target_kind, payload->'target'->>'id' AS target_id
     FROM event_store_events
     WHERE stream_id = $1
       AND stream_version <= $2
       AND event_type IN ('catalog.display-template.created', 'catalog.display-template.revised')
     ORDER BY stream_version DESC
     LIMIT $3"#;
/// `persistDisplayIdentities`.
pub const PERSIST_IDENTITIES_SQL: &str = r#"INSERT INTO catalog_item_display_identities (
       catalog_item_id,
       language_code,
       title,
       subtitle,
       display_template_key,
       display_template_target_kind,
       display_template_target_id,
       display_identity_hash,
       resolver_version,
       resolved_at,
       resolution_status,
       missing_tokens,
       updated_at
     )
     SELECT
       input.catalog_item_id,
       input.language_code,
       input.title,
       input.subtitle,
       input.display_template_key,
       input.display_template_target_kind,
       input.display_template_target_id,
       input.display_identity_hash,
       input.resolver_version,
       input.resolved_at,
       input.resolution_status,
       input.missing_tokens::jsonb,
       input.resolved_at
     FROM unnest(
       $1::text[],
       $2::text[],
       $3::text[],
       $4::text[],
       $5::text[],
       $6::text[],
       $7::text[],
       $8::text[],
       $9::integer[],
       $10::timestamptz[],
       $11::text[],
       $12::text[]
     ) AS input(
       catalog_item_id,
       language_code,
       title,
       subtitle,
       display_template_key,
       display_template_target_kind,
       display_template_target_id,
       display_identity_hash,
       resolver_version,
       resolved_at,
       resolution_status,
       missing_tokens
     )
     ON CONFLICT (catalog_item_id, language_code) DO UPDATE SET
       title = EXCLUDED.title,
       subtitle = EXCLUDED.subtitle,
       display_template_key = EXCLUDED.display_template_key,
       display_template_target_kind = EXCLUDED.display_template_target_kind,
       display_template_target_id = EXCLUDED.display_template_target_id,
       display_identity_hash = EXCLUDED.display_identity_hash,
       resolver_version = EXCLUDED.resolver_version,
       resolved_at = EXCLUDED.resolved_at,
       resolution_status = EXCLUDED.resolution_status,
       missing_tokens = EXCLUDED.missing_tokens,
       updated_at = EXCLUDED.updated_at"#;
/// `loadFieldDefinitions`.
pub const FIELD_KEYS_SQL: &str = r#"SELECT field_id, key
     FROM catalog_fields
     WHERE field_id = ANY($1)"#;

/// `loadNameMap` over blueprints.
pub const BLUEPRINT_NAMES_SQL: &str =
    "SELECT blueprint_id AS id, name AS name FROM catalog_blueprints WHERE blueprint_id = ANY($1)";
/// `loadNameMap` over fields.
pub const FIELD_NAMES_SQL: &str =
    "SELECT field_id AS id, name AS name FROM catalog_fields WHERE field_id = ANY($1)";
/// `loadNameMap` over categories.
pub const CATEGORY_NAMES_SQL: &str =
    "SELECT category_id AS id, name AS name FROM catalog_categories WHERE category_id = ANY($1)";

/// `SELECT * FROM catalog_items WHERE catalog_item_id = ANY($1)`, the columns
/// the pages use. The time is read as the `Date` node-postgres parses it to
/// serializes: whole milliseconds, UTC. That text is also what is bound back.
/// `in_range` is false for a time whose ISO text would not have a four-digit
/// year; the group stalls on it.
pub const ITEMS_SQL: &str = r#"SELECT catalog_item_id, language_code, title_i18n::text, title, subtitle_i18n::text, subtitle,
       description_i18n::text, description, blueprint_id, status, field_values::text, category_ids::text,
       tags::text, image_urls::text, product_asset_sets::text, image_fallback::text,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
       (updated_at >= '0001-01-01 00:00:00+00'::timestamptz AND updated_at < '10000-01-01 00:00:00+00'::timestamptz) AS in_range,
       source_stream_version
FROM catalog_items WHERE catalog_item_id = ANY($1)"#;
/// The same rows' versions and field values, which a refresh checks and finds
/// every item's reference records in before it writes.
pub const ITEM_FIELD_VALUES_SQL: &str = "SELECT catalog_item_id, source_stream_version, field_values::text FROM catalog_items WHERE catalog_item_id = ANY($1)";
/// `loadExternalProductReferencesByItemId`.
pub const PRODUCT_REFERENCES_SQL: &str = r#"SELECT catalog_item_id, provider_key, external_key, selected_options::text,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
       (updated_at >= '0001-01-01 00:00:00+00'::timestamptz AND updated_at < '10000-01-01 00:00:00+00'::timestamptz) AS in_range
FROM catalog_external_product_references
WHERE catalog_item_id = ANY($1)
ORDER BY catalog_item_id ASC, provider_key ASC, external_key ASC"#;
/// `loadExternalCatalogItemReferencesByItemId`.
pub const ITEM_REFERENCES_SQL: &str = r#"SELECT catalog_item_id, provider_key, external_key,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
       (updated_at >= '0001-01-01 00:00:00+00'::timestamptz AND updated_at < '10000-01-01 00:00:00+00'::timestamptz) AS in_range
FROM catalog_external_catalog_item_references
WHERE catalog_item_id = ANY($1)
ORDER BY catalog_item_id ASC, provider_key ASC, external_key ASC"#;
/// `loadCatalogItemSourceHistory`.
pub const ITEM_HISTORY_SQL: &str = r#"SELECT event_id::text, event_type, payload::text, stream_version::bigint
FROM event_store_events
WHERE stream_id = $1 AND stream_version <= $2::bigint
ORDER BY stream_version ASC"#;
/// The admin pages' `loadReferenceRecordRows`: the projected records.
pub const PAGE_REFERENCES_SQL: &str = r#"SELECT reference_record_id, type_key, key, name, attributes::text, relationships::text, status
FROM catalog_reference_records
WHERE reference_record_id = ANY($1)"#;
/// The display identity's `loadReferenceRecordRows`: the records' events.
pub const REFERENCE_HISTORY_SQL: &str = r#"SELECT substring(stream_id from length('catalog.reference-record-') + 1) AS reference_record_id,
       stream_version::bigint, event_type, payload::text
FROM event_store_events
WHERE stream_id = ANY (
  SELECT 'catalog.reference-record-' || reference_id FROM unnest($1::text[]) AS reference_id
)
ORDER BY stream_id, stream_version"#;
/// `loadActiveDisplayTemplates`.
pub const TEMPLATES_SQL: &str = r#"SELECT key, target_kind, target_id, priority, title_template, subtitle_template, required_field_keys::text
FROM catalog_display_templates
WHERE status = 'active'
ORDER BY priority DESC, key ASC"#;
/// `listPublishableCatalogItemAliases` for every item of the refresh, which
/// the incumbent reads one item at a time.
pub const ITEM_ALIASES_SQL: &str = r#"SELECT catalog_item_id, alias_text, normalized_alias_text, alias_language_code, alias_type, confidence
FROM catalog_item_aliases
WHERE catalog_item_id = ANY($1) AND review_status = ANY($2::text[])
ORDER BY alias_type ASC, normalized_alias_text ASC"#;
/// `listPublishableReferenceRecordAliases`, read the same way.
pub const REFERENCE_ALIASES_SQL: &str = r#"SELECT reference_record_id, alias_text, normalized_alias_text, alias_language_code, alias_type, confidence
FROM catalog_reference_record_aliases
WHERE reference_record_id = ANY($1) AND review_status = ANY($2::text[])
ORDER BY alias_type ASC, normalized_alias_text ASC"#;
