//! The incumbent's statements, as its projection helpers build them, with the
//! same parameter order. Whitespace differs; nothing else does.

pub const CREATE_ITEM: &str = "INSERT INTO discovery_item_detail_catalog_items (catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, description_i18n, description, status, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9, $10, $11) ON CONFLICT (catalog_item_id) DO UPDATE SET slug = EXCLUDED.slug, language_code = EXCLUDED.language_code, title_i18n = EXCLUDED.title_i18n, title = EXCLUDED.title, subtitle_i18n = EXCLUDED.subtitle_i18n, subtitle = EXCLUDED.subtitle, description_i18n = EXCLUDED.description_i18n, description = EXCLUDED.description, updated_at = EXCLUDED.updated_at";

pub const ASSIGN_BLUEPRINT: &str = "UPDATE discovery_item_detail_catalog_items SET blueprint_id = $1, updated_at = $2 WHERE catalog_item_id = $3";

pub const SET_FIELD: &str = "UPDATE discovery_item_detail_catalog_items SET field_values = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb) FROM (SELECT candidate.value, candidate.ordinal
     FROM jsonb_array_elements(field_values) WITH ORDINALITY AS candidate(value, ordinal)
     WHERE NOT (candidate.value #>> '{fieldId}' = $1)
     UNION ALL
     SELECT $2::jsonb AS value, 2147483647 AS ordinal) AS projected(value, ordinal)), updated_at = $3 WHERE catalog_item_id = $4";

pub const CLEAR_FIELD: &str = "UPDATE discovery_item_detail_catalog_items SET field_values = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb) FROM (SELECT candidate.value, candidate.ordinal
     FROM jsonb_array_elements(field_values) WITH ORDINALITY AS candidate(value, ordinal)
     WHERE NOT (candidate.value #>> '{fieldId}' = $1)) AS projected(value, ordinal)), updated_at = $2 WHERE catalog_item_id = $3";

pub const ASSIGN_CATEGORY: &str = "UPDATE discovery_item_detail_catalog_items SET category_ids = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb) FROM (SELECT candidate.value, MIN(candidate.ordinal) AS ordinal
               FROM jsonb_array_elements(category_ids || jsonb_build_array($1::jsonb)) WITH ORDINALITY AS candidate(value, ordinal)
               GROUP BY candidate.value) AS projected(value, ordinal)), updated_at = $2 WHERE catalog_item_id = $3";

pub const REMOVE_CATEGORY: &str = "UPDATE discovery_item_detail_catalog_items SET category_ids = (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb) FROM (SELECT candidate.value, candidate.ordinal
     FROM jsonb_array_elements(category_ids) WITH ORDINALITY AS candidate(value, ordinal)
     WHERE NOT (candidate.value = $1::jsonb)) AS projected(value, ordinal)), updated_at = $2 WHERE catalog_item_id = $3";

pub const ITEM_STATUS: &str = "UPDATE discovery_item_detail_catalog_items SET status = $1, updated_at = $2 WHERE catalog_item_id = $3";

pub const ITEM_SLUG: &str =
    "SELECT slug FROM discovery_item_detail_catalog_items WHERE catalog_item_id = $1";

pub const DISPLAY: &str = "UPDATE discovery_item_detail_catalog_items
     SET slug = $2,
         language_code = $3,
         title_i18n = $4,
         title = $5,
         subtitle_i18n = $6,
         subtitle = $7,
         display_badges = $8,
         updated_at = $9
     WHERE catalog_item_id = $1";

pub const DESCRIPTION: &str = "UPDATE discovery_item_detail_catalog_items SET description_i18n = $1::jsonb, description = $2, updated_at = $3 WHERE catalog_item_id = $4";

pub const TAGS: &str = "UPDATE discovery_item_detail_catalog_items SET tags = $1::jsonb, updated_at = $2 WHERE catalog_item_id = $3";

pub const IMAGE_URLS: &str = "UPDATE discovery_item_detail_catalog_items SET image_urls = $1::jsonb, updated_at = $2 WHERE catalog_item_id = $3";

pub const PRODUCT_ASSET_SETS: &str = "UPDATE discovery_item_detail_catalog_items SET product_asset_sets = $1::jsonb, updated_at = $2 WHERE catalog_item_id = $3";

pub const IMAGE_FALLBACK: &str = "UPDATE discovery_item_detail_catalog_items SET image_fallback = $1, updated_at = $2 WHERE catalog_item_id = $3";

pub const DELETE_CONTENTS: &str = "DELETE FROM discovery_item_detail_product_contents
     WHERE container_catalog_item_id = $1
       AND (
         (container_product_id IS NULL AND $2::text IS NULL)
         OR container_product_id = $2
       )";

pub const CONTENT_LINE: &str = "INSERT INTO discovery_item_detail_product_contents (
         line_id,
         container_catalog_item_id,
         container_selected_options,
         container_product_id,
         contained_catalog_item_id,
         contained_selected_options,
         contained_product_id,
         quantity,
         content_type_id,
         content_type_display_name,
         inclusion_policy_id,
         inclusion_policy_display_name,
         provenance,
         resolution_status,
         target_lifecycle_status,
         resolved_fact_hash,
         resolver_version,
         resolved_at,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
       ON CONFLICT (line_id) DO UPDATE SET
         container_catalog_item_id = EXCLUDED.container_catalog_item_id,
         container_selected_options = EXCLUDED.container_selected_options,
         container_product_id = EXCLUDED.container_product_id,
         contained_catalog_item_id = EXCLUDED.contained_catalog_item_id,
         contained_selected_options = EXCLUDED.contained_selected_options,
         contained_product_id = EXCLUDED.contained_product_id,
         quantity = EXCLUDED.quantity,
         content_type_id = EXCLUDED.content_type_id,
         content_type_display_name = EXCLUDED.content_type_display_name,
         inclusion_policy_id = EXCLUDED.inclusion_policy_id,
         inclusion_policy_display_name = EXCLUDED.inclusion_policy_display_name,
         provenance = EXCLUDED.provenance,
         resolution_status = EXCLUDED.resolution_status,
         target_lifecycle_status = EXCLUDED.target_lifecycle_status,
         resolved_fact_hash = EXCLUDED.resolved_fact_hash,
         resolver_version = EXCLUDED.resolver_version,
         resolved_at = EXCLUDED.resolved_at,
         updated_at = EXCLUDED.updated_at";

pub const BLUEPRINT: &str = "INSERT INTO discovery_item_detail_catalog_blueprints (blueprint_id, name, updated_at) VALUES ($1, $2, $3) ON CONFLICT (blueprint_id) DO UPDATE SET name = EXCLUDED.name, updated_at = EXCLUDED.updated_at";

pub const DIMENSION_RULES: &str = "INSERT INTO discovery_item_detail_catalog_blueprints (
          blueprint_id,
          name,
          dimension_rules,
          updated_at
        ) VALUES (
          $1,
          COALESCE((SELECT name FROM discovery_item_detail_catalog_blueprints WHERE blueprint_id = $1), $1),
          $2,
          $3
        )
        ON CONFLICT (blueprint_id) DO UPDATE SET
          dimension_rules = EXCLUDED.dimension_rules,
          updated_at = EXCLUDED.updated_at";

pub const DIMENSION_ORDER: &str = "INSERT INTO discovery_item_detail_catalog_blueprints (
          blueprint_id,
          name,
          canonical_dimension_order,
          updated_at
        ) VALUES (
          $1,
          COALESCE((SELECT name FROM discovery_item_detail_catalog_blueprints WHERE blueprint_id = $1), $1),
          $2,
          $3
        )
        ON CONFLICT (blueprint_id) DO UPDATE SET
          canonical_dimension_order = EXCLUDED.canonical_dimension_order,
          updated_at = EXCLUDED.updated_at";

pub const CATEGORY: &str = "INSERT INTO discovery_item_detail_catalog_categories (category_id, slug, name, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (category_id) DO UPDATE SET slug = EXCLUDED.slug, name = EXCLUDED.name, updated_at = EXCLUDED.updated_at";

pub const CATEGORY_SLUG: &str =
    "SELECT slug FROM discovery_item_detail_catalog_categories WHERE category_id = $1";

pub const FIELD: &str = "INSERT INTO discovery_item_detail_catalog_fields (field_id, name, updated_at) VALUES ($1, $2, $3) ON CONFLICT (field_id) DO UPDATE SET name = EXCLUDED.name, updated_at = EXCLUDED.updated_at";

pub const CREATE_REFERENCE: &str = "INSERT INTO discovery_item_detail_catalog_reference_records (reference_record_id, type_key, key, name, attributes, relationships, status, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8) ON CONFLICT (reference_record_id) DO UPDATE SET type_key = EXCLUDED.type_key, key = EXCLUDED.key, name = EXCLUDED.name, attributes = EXCLUDED.attributes, relationships = EXCLUDED.relationships, updated_at = EXCLUDED.updated_at";

pub const REVISE_REFERENCE: &str = "INSERT INTO discovery_item_detail_catalog_reference_records (reference_record_id, type_key, key, name, attributes, relationships, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7) ON CONFLICT (reference_record_id) DO UPDATE SET type_key = EXCLUDED.type_key, key = EXCLUDED.key, name = EXCLUDED.name, attributes = EXCLUDED.attributes, relationships = EXCLUDED.relationships, updated_at = EXCLUDED.updated_at";

pub const REFERENCE_STATUS: &str = "UPDATE discovery_item_detail_catalog_reference_records SET status = $1, updated_at = $2 WHERE reference_record_id = $3";

pub const CREATE_DIMENSION: &str = "INSERT INTO discovery_item_detail_catalog_dimensions (dimension_id, name, value_kind, updated_at) VALUES ($1, $2, $3, $4) ON CONFLICT (dimension_id) DO UPDATE SET name = EXCLUDED.name, value_kind = EXCLUDED.value_kind, updated_at = EXCLUDED.updated_at";

pub const REVISE_DIMENSION: &str = "INSERT INTO discovery_item_detail_catalog_dimensions (dimension_id, name, value_kind, updated_at)
         VALUES ($1, $2, COALESCE($3, 'unordered'), $4)
         ON CONFLICT (dimension_id) DO UPDATE SET
           name = EXCLUDED.name,
           value_kind = COALESCE($3, discovery_item_detail_catalog_dimensions.value_kind),
           updated_at = EXCLUDED.updated_at";

pub const OPTION: &str = "INSERT INTO discovery_item_detail_catalog_dimension_options (option_id, dimension_id, code, label_i18n, label, display_order, numeric_value, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8) ON CONFLICT (option_id) DO UPDATE SET dimension_id = EXCLUDED.dimension_id, code = EXCLUDED.code, label_i18n = EXCLUDED.label_i18n, label = EXCLUDED.label, display_order = EXCLUDED.display_order, numeric_value = EXCLUDED.numeric_value, updated_at = EXCLUDED.updated_at";

/// The same, from an event that carries the option's applicability.
pub const OPTION_WITH_APPLICABILITY: &str = "INSERT INTO discovery_item_detail_catalog_dimension_options (option_id, dimension_id, code, label_i18n, label, display_order, numeric_value, updated_at, applies_when) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb) ON CONFLICT (option_id) DO UPDATE SET dimension_id = EXCLUDED.dimension_id, code = EXCLUDED.code, label_i18n = EXCLUDED.label_i18n, label = EXCLUDED.label, display_order = EXCLUDED.display_order, numeric_value = EXCLUDED.numeric_value, updated_at = EXCLUDED.updated_at, applies_when = EXCLUDED.applies_when";

pub const OPTION_ORDER: &str = "UPDATE discovery_item_detail_catalog_dimension_options SET display_order = $1, updated_at = $2 WHERE dimension_id = $3 AND option_id = $4";

pub const REDIRECT: &str = "INSERT INTO discovery_slug_redirects (
       entity_kind,
       slug,
       entity_id,
       target_slug,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (entity_kind, slug) DO UPDATE SET
       entity_id = EXCLUDED.entity_id,
       target_slug = EXCLUDED.target_slug,
       updated_at = EXCLUDED.updated_at";

// Fan-out: the affected items, then the batched page refresh.

pub const BY_BLUEPRINT: &str = "SELECT catalog_item_id AS catalog_item_id FROM discovery_item_detail_catalog_items WHERE blueprint_id = $1";

pub const BY_CATEGORY: &str = "SELECT catalog_item_id AS catalog_item_id FROM discovery_item_detail_catalog_items WHERE category_ids @> $1::jsonb";

pub const BY_FIELD: &str = "SELECT catalog_item_id AS catalog_item_id FROM discovery_item_detail_catalog_items WHERE field_values @> $1::jsonb";

pub const BY_DIMENSION: &str = "SELECT DISTINCT item.catalog_item_id
     FROM discovery_item_detail_catalog_items AS item
     INNER JOIN discovery_item_detail_catalog_blueprints AS blueprint
       ON blueprint.blueprint_id = item.blueprint_id
     WHERE COALESCE(blueprint.canonical_dimension_order, '[]'::jsonb) @> $1::jsonb
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(blueprint.dimension_rules, '[]'::jsonb)) AS rule(value)
          WHERE rule.value->>'dimensionId' = $2
             OR EXISTS (
               SELECT 1
               FROM jsonb_array_elements(COALESCE(rule.value->'appliesWhen', '[]'::jsonb)) AS clause(value)
               WHERE clause.value->>'dimensionId' = $2
             )
        )
     ORDER BY item.catalog_item_id";

/// The Blueprints that allow an option, as `[{"allowedOptionIds":[id]}]`.
pub const ALLOWING: &str = "SELECT blueprint_id
     FROM discovery_item_detail_catalog_blueprints
     WHERE dimension_rules @> $1::jsonb
     ORDER BY blueprint_id";

/// Whether one of the options in $2 is allowed by every Blueprint in $1, by its rule of
/// the options' own Dimension, $3, by which the incumbent finds the items.
pub const COVERED: &str = "SELECT later.option_id
     FROM unnest($2::text[]) AS later(option_id)
     WHERE NOT EXISTS (
       SELECT 1
       FROM discovery_item_detail_catalog_blueprints AS blueprint
       WHERE blueprint.blueprint_id = ANY($1::text[])
         AND NOT blueprint.dimension_rules
           @> jsonb_build_array(jsonb_build_object('dimensionId', $3::text, 'allowedOptionIds', jsonb_build_array(later.option_id)))
     )
     LIMIT 1";

pub const BY_BLUEPRINTS: &str = "SELECT catalog_item_id, blueprint_id FROM discovery_item_detail_catalog_items WHERE blueprint_id = ANY($1::text[])";

/// The product schema alone, of items whose Blueprint's is given. One that stands is
/// not written again.
pub const PAGE_SCHEMAS: &str = "UPDATE discovery_item_detail_pages AS page
     SET product_schema = given.schema
     FROM (
       SELECT item.catalog_item_id, blueprint.schema::jsonb AS schema
       FROM unnest($1::text[], $2::text[]) AS item(catalog_item_id, blueprint_id)
       INNER JOIN unnest($3::text[], $4::text[]) AS blueprint(blueprint_id, schema)
         ON blueprint.blueprint_id = item.blueprint_id
     ) AS given
     WHERE page.catalog_item_id = given.catalog_item_id
       AND page.product_schema IS DISTINCT FROM given.schema";

pub const RELATED: &str = "SELECT DISTINCT reference_record_id
       FROM discovery_item_detail_catalog_reference_records, jsonb_array_elements(relationships) AS relationship
       WHERE relationship->>'referenceId' = ANY($1::text[])";

pub const BY_REFERENCE: &str = "SELECT DISTINCT catalog_item_id
     FROM discovery_item_detail_catalog_items, jsonb_array_elements(field_values) AS field_value
     WHERE field_value->'value'->>'referenceId' = $1
        OR field_value->'value'->>'reference_record_id' = $1";

// The page refresh.

pub const ITEMS: &str = "SELECT catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, status, field_values, category_ids, tags, image_urls, product_asset_sets, image_fallback, updated_at FROM discovery_item_detail_catalog_items WHERE catalog_item_id = ANY($1)";

pub const DELETE_PAGES: &str =
    "DELETE FROM discovery_item_detail_pages WHERE catalog_item_id = ANY($1)";

pub const DEDUPE_CATEGORIES: &str = "UPDATE discovery_item_detail_catalog_items SET category_ids = $1::jsonb WHERE catalog_item_id = $2";

pub const FIELD_NAMES: &str = "SELECT field_id AS id, name AS name FROM discovery_item_detail_catalog_fields WHERE field_id = ANY($1)";

pub const CATEGORIES: &str = "SELECT category_id, name, slug
     FROM discovery_item_detail_catalog_categories
     WHERE category_id = ANY($1)";

pub const BLUEPRINT_NAMES: &str = "SELECT blueprint_id AS id, name AS name FROM discovery_item_detail_catalog_blueprints WHERE blueprint_id = ANY($1)";

pub const REFERENCES: &str =
    "SELECT reference_record_id, type_key, key, name, attributes, relationships, status
     FROM discovery_item_detail_catalog_reference_records
     WHERE reference_record_id = ANY($1)";

/// The incumbent reads `SELECT *`; these are the columns its schema builder uses.
pub const SCHEMA_BLUEPRINT: &str = "SELECT blueprint_id, name, dimension_rules, canonical_dimension_order FROM discovery_item_detail_catalog_blueprints WHERE blueprint_id = $1";

pub const SCHEMA_DIMENSIONS: &str = "SELECT dimension_id, name, value_kind
           FROM discovery_item_detail_catalog_dimensions
           WHERE dimension_id = ANY($1)";

pub const SCHEMA_OPTIONS: &str = "SELECT option_id, code, label_i18n, label, display_order, numeric_value::float8 AS numeric_value, applies_when
           FROM discovery_item_detail_catalog_dimension_options
           WHERE option_id = ANY($1)";

pub const PAGE: &str = "INSERT INTO discovery_item_detail_pages (catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, blueprint, status, field_values, categories, tags, image_urls, product_asset_sets, image_fallback, product_schema, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, $13, $14::jsonb, $15::jsonb, $16::jsonb, $17::jsonb, $18::jsonb, $19, $20, $21) ON CONFLICT (catalog_item_id) DO UPDATE SET slug = EXCLUDED.slug, language_code = EXCLUDED.language_code, title_i18n = EXCLUDED.title_i18n, title = EXCLUDED.title, subtitle_i18n = EXCLUDED.subtitle_i18n, subtitle = EXCLUDED.subtitle, display_badges = EXCLUDED.display_badges, description_i18n = EXCLUDED.description_i18n, description = EXCLUDED.description, blueprint_id = EXCLUDED.blueprint_id, blueprint = EXCLUDED.blueprint, status = EXCLUDED.status, field_values = EXCLUDED.field_values, categories = EXCLUDED.categories, tags = EXCLUDED.tags, image_urls = EXCLUDED.image_urls, product_asset_sets = EXCLUDED.product_asset_sets, image_fallback = EXCLUDED.image_fallback, product_schema = EXCLUDED.product_schema, updated_at = EXCLUDED.updated_at";
