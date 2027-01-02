//! Fixed statements, with the parameter order of the live-table handlers.

pub(super) const CREATE_ITEM: &str = "INSERT INTO discovery_search_catalog_items (catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, description_i18n, description, status, updated_at)
 VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9, $10, $11)
 ON CONFLICT (catalog_item_id) DO UPDATE SET
   slug = EXCLUDED.slug,
   language_code = EXCLUDED.language_code,
   title_i18n = EXCLUDED.title_i18n,
   title = EXCLUDED.title,
   subtitle_i18n = EXCLUDED.subtitle_i18n,
   subtitle = EXCLUDED.subtitle,
   description_i18n = EXCLUDED.description_i18n,
   description = EXCLUDED.description,
   updated_at = EXCLUDED.updated_at";

pub(super) const SET_FIELD: &str = "UPDATE discovery_search_catalog_items SET field_values =
 (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb)
    FROM (SELECT candidate.value, candidate.ordinal
    FROM jsonb_array_elements(field_values)
    WITH ORDINALITY AS candidate(value, ordinal)
    WHERE NOT (candidate.value #>> '{fieldId}' = $1)
    UNION ALL SELECT $2::jsonb AS value, 2147483647 AS ordinal) AS projected(value, ordinal)),
 updated_at = $3 WHERE catalog_item_id = $4";

pub(super) const CLEAR_FIELD: &str = "UPDATE discovery_search_catalog_items SET field_values =
 (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb)
    FROM (SELECT candidate.value, candidate.ordinal
    FROM jsonb_array_elements(field_values)
    WITH ORDINALITY AS candidate(value, ordinal)
    WHERE NOT (candidate.value #>> '{fieldId}' = $1)) AS projected(value, ordinal)),
 updated_at = $2 WHERE catalog_item_id = $3";

pub(super) const ASSIGN: &str = "UPDATE discovery_search_catalog_items SET category_ids =
 (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb)
    FROM (SELECT candidate.value, MIN(candidate.ordinal) AS ordinal
    FROM jsonb_array_elements(category_ids || jsonb_build_array($1::jsonb))
    WITH ORDINALITY AS candidate(value, ordinal)
    GROUP BY candidate.value) AS projected(value, ordinal)),
 updated_at = $2 WHERE catalog_item_id = $3";

pub(super) const REMOVE: &str = "UPDATE discovery_search_catalog_items SET category_ids =
 (SELECT COALESCE(jsonb_agg(projected.value ORDER BY projected.ordinal), '[]'::jsonb)
    FROM (SELECT candidate.value, candidate.ordinal
    FROM jsonb_array_elements(category_ids)
    WITH ORDINALITY AS candidate(value, ordinal)
    WHERE NOT (candidate.value = $1::jsonb)) AS projected(value, ordinal)),
 updated_at = $2 WHERE catalog_item_id = $3";

pub(super) const BLUEPRINT: &str =
    "INSERT INTO discovery_search_catalog_blueprints (blueprint_id, name, updated_at)
 VALUES ($1, $2, $3)
 ON CONFLICT (blueprint_id) DO UPDATE SET
   name = EXCLUDED.name,
   updated_at = EXCLUDED.updated_at";

pub(super) const RULE: &str = "INSERT INTO discovery_search_catalog_blueprint_dimensions (blueprint_id, dimension_id, required, allowed_option_ids, applies_when, display_order, updated_at)
 VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
 ON CONFLICT (blueprint_id, dimension_id) DO UPDATE SET
   required = EXCLUDED.required,
   allowed_option_ids = EXCLUDED.allowed_option_ids,
   applies_when = EXCLUDED.applies_when,
   display_order = EXCLUDED.display_order,
   updated_at = EXCLUDED.updated_at";

pub(super) const FIELD: &str = "INSERT INTO discovery_search_catalog_fields (field_id, key, name, value_type, filterable, searchable, sortable, updated_at)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
 ON CONFLICT (field_id) DO UPDATE SET
   key = EXCLUDED.key,
   name = EXCLUDED.name,
   value_type = EXCLUDED.value_type,
   filterable = EXCLUDED.filterable,
   searchable = EXCLUDED.searchable,
   sortable = EXCLUDED.sortable,
   updated_at = EXCLUDED.updated_at";

pub(super) const CREATE_REFERENCE: &str = "INSERT INTO discovery_search_catalog_reference_records (reference_record_id, type_key, key, slug, name, attributes, relationships, status, updated_at)
 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
 ON CONFLICT (reference_record_id) DO UPDATE SET
   type_key = EXCLUDED.type_key,
   key = EXCLUDED.key,
   slug = EXCLUDED.slug,
   name = EXCLUDED.name,
   attributes = EXCLUDED.attributes,
   relationships = EXCLUDED.relationships,
   updated_at = EXCLUDED.updated_at";

pub(super) const REVISE_REFERENCE: &str = "INSERT INTO discovery_search_catalog_reference_records (reference_record_id, type_key, key, slug, name, attributes, relationships, updated_at)
 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
 ON CONFLICT (reference_record_id) DO UPDATE SET
   type_key = EXCLUDED.type_key,
   key = EXCLUDED.key,
   slug = EXCLUDED.slug,
   name = EXCLUDED.name,
   attributes = EXCLUDED.attributes,
   relationships = EXCLUDED.relationships,
   updated_at = EXCLUDED.updated_at";

pub(super) const DIMENSION: &str =
    "INSERT INTO discovery_search_catalog_dimensions (dimension_id, name, value_kind, updated_at)
 VALUES ($1, $2, $3, $4)
 ON CONFLICT (dimension_id) DO UPDATE SET
   name = EXCLUDED.name,
   value_kind = EXCLUDED.value_kind,
   updated_at = EXCLUDED.updated_at";

pub(super) const OPTION: &str = "INSERT INTO discovery_search_catalog_dimension_options (option_id, dimension_id, code, label, display_order, numeric_value, status, updated_at)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
 ON CONFLICT (option_id) DO UPDATE SET
   dimension_id = EXCLUDED.dimension_id,
   code = EXCLUDED.code,
   label = EXCLUDED.label,
   display_order = EXCLUDED.display_order,
   numeric_value = EXCLUDED.numeric_value,
   status = EXCLUDED.status,
   updated_at = EXCLUDED.updated_at";

pub(super) const OPTION_WITH_APPLICABILITY: &str = "INSERT INTO discovery_search_catalog_dimension_options (option_id, dimension_id, code, label, display_order, numeric_value, status, updated_at, applies_when)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
 ON CONFLICT (option_id) DO UPDATE SET
   dimension_id = EXCLUDED.dimension_id,
   code = EXCLUDED.code,
   label = EXCLUDED.label,
   display_order = EXCLUDED.display_order,
   numeric_value = EXCLUDED.numeric_value,
   status = EXCLUDED.status,
   updated_at = EXCLUDED.updated_at,
   applies_when = EXCLUDED.applies_when";

pub(super) const REDIRECT: &str = "INSERT INTO discovery_slug_redirects ( entity_kind, slug, entity_id, target_slug, updated_at )
 VALUES ($1, $2, $3, $4, $5) ON CONFLICT (entity_kind, slug) DO UPDATE SET
 entity_id = EXCLUDED.entity_id, target_slug = EXCLUDED.target_slug, updated_at = EXCLUDED.updated_at";

macro_rules! missing {
    ($table:literal) => {
        concat!(
            "DELETE FROM ",
            $table,
            " AS search_item
    WHERE search_item.catalog_item_id = $1
      AND NOT EXISTS (
        SELECT 1
        FROM discovery_search_catalog_items AS source_item
        WHERE source_item.catalog_item_id = search_item.catalog_item_id
      )"
        )
    };
}
pub(super) const MISSING: &str = missing!("discovery_search_items");
pub(super) const SHADOW_MISSING: &str = missing!("discovery_search_items_rebuild");

macro_rules! archived {
    ($table:literal) => {
        concat!(
            "DELETE FROM ",
            $table,
            " AS search_item
    WHERE search_item.catalog_item_id = $1
      AND EXISTS (
        SELECT 1
        FROM discovery_search_catalog_items AS source_item
        WHERE source_item.catalog_item_id = search_item.catalog_item_id
          AND source_item.status = 'archived'
          AND source_item.updated_at = $2
      )"
        )
    };
}
pub(super) const ARCHIVED: &str = archived!("discovery_search_items");
pub(super) const SHADOW_ARCHIVED: &str = archived!("discovery_search_items_rebuild");

pub(super) const CATEGORY: &str = "INSERT INTO discovery_search_catalog_categories (
       category_id,
       slug,
       name,
       status,
       last_global_position,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5::bigint, $6)
     ON CONFLICT (category_id) DO UPDATE SET
       slug = EXCLUDED.slug,
       name = EXCLUDED.name,
       last_global_position = EXCLUDED.last_global_position,
       updated_at = EXCLUDED.updated_at
     WHERE discovery_search_catalog_categories.last_global_position <= EXCLUDED.last_global_position";

pub(super) const CATEGORY_STATUS: &str = "UPDATE discovery_search_catalog_categories
     SET status = $2,
         last_global_position = $3::bigint,
         updated_at = $4
     WHERE category_id = $1
       AND last_global_position <= $3::bigint";

pub(super) const CATEGORIES: &str = "SELECT category_id, name, slug
     FROM discovery_search_catalog_categories
     WHERE category_id = ANY($1)
       AND status = 'active'";

pub(super) const FIELDS: &str = "SELECT field_id, key, name, value_type, filterable
     FROM discovery_search_catalog_fields
     WHERE filterable = true
       AND field_id = ANY($1)";

pub(super) const OPTIONS: &str = "SELECT
       rule.dimension_id,
       dimension.name AS dimension_name,
       dimension.value_kind,
       option.option_id,
       option.label AS option_label,
       rule.display_order AS blueprint_display_order,
       option.display_order AS option_display_order,
       option.numeric_value
     FROM discovery_search_catalog_blueprint_dimensions AS rule
     INNER JOIN discovery_search_catalog_dimensions AS dimension
       ON dimension.dimension_id = rule.dimension_id
     INNER JOIN LATERAL jsonb_array_elements_text(rule.allowed_option_ids)
    WITH ORDINALITY AS allowed(option_id, allowed_order)
       ON true
     INNER JOIN discovery_search_catalog_dimension_options AS option
       ON option.option_id = allowed.option_id
      AND option.dimension_id = rule.dimension_id
      AND option.status = 'active'
     WHERE rule.blueprint_id = $1
     ORDER BY rule.display_order ASC, allowed.allowed_order ASC, option.display_order ASC, option.label ASC";

pub(super) const CONTENTS: &str = "SELECT content_search_text, content_search_text_simple
     FROM discovery_search_product_contents
     WHERE container_catalog_item_id = $1";

pub(super) const LINE: &str = "INSERT INTO discovery_search_product_contents (
       line_id,
       container_catalog_item_id,
       container_product_id,
       contained_catalog_item_id,
       contained_product_id,
       content_type_id,
       content_type_search_weight,
       content_search_text,
       content_search_text_simple,
       search_text,
       search_text_simple,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, to_tsvector('english', $8), to_tsvector('simple', $9), $10)
     ON CONFLICT (line_id) DO UPDATE SET
       container_catalog_item_id = EXCLUDED.container_catalog_item_id,
       container_product_id = EXCLUDED.container_product_id,
       contained_catalog_item_id = EXCLUDED.contained_catalog_item_id,
       contained_product_id = EXCLUDED.contained_product_id,
       content_type_id = EXCLUDED.content_type_id,
       content_type_search_weight = EXCLUDED.content_type_search_weight,
       content_search_text = EXCLUDED.content_search_text,
       content_search_text_simple = EXCLUDED.content_search_text_simple,
       search_text = EXCLUDED.search_text,
       search_text_simple = EXCLUDED.search_text_simple,
       updated_at = EXCLUDED.updated_at";

pub(super) const DELETE_LINES: &str = "DELETE FROM discovery_search_product_contents
     WHERE container_catalog_item_id = $1
       AND (
         (container_product_id IS NULL AND $2::text IS NULL)
         OR container_product_id = $2
       )";

pub(super) const UPDATE_LINES: &str = "UPDATE discovery_search_product_contents
     SET content_search_text = $2,
         content_search_text_simple = $3,
         search_text = to_tsvector('english', $2),
         search_text_simple = to_tsvector('simple', $3),
         updated_at = $4
     WHERE contained_catalog_item_id = $1
     RETURNING container_catalog_item_id";

pub(super) const ITEM: &str =
    "SELECT * FROM discovery_search_catalog_items WHERE catalog_item_id = $1";

pub(super) const SLICE_ITEMS: &str =
    "SELECT * FROM discovery_search_catalog_items WHERE catalog_item_id = ANY($1::text[])";

/// Which items of a slice contain products. `CONTENTS` then reads each one's
/// lines, whose order nothing states and the text vectors keep.
pub(super) const SLICE_CONTAINERS: &str = "SELECT DISTINCT container_catalog_item_id
     FROM discovery_search_product_contents
     WHERE container_catalog_item_id = ANY($1::text[])";

macro_rules! missing_terms {
    ($table:literal) => {
        concat!("DELETE FROM ", $table, " WHERE catalog_item_id = $1
       AND NOT EXISTS (SELECT 1 FROM discovery_search_catalog_items WHERE catalog_item_id = $1)")
    };
}
pub(super) const MISSING_TERMS: &str = missing_terms!("discovery_search_item_identity_terms");
pub(super) const SHADOW_MISSING_TERMS: &str =
    missing_terms!("discovery_search_item_identity_terms_rebuild");

macro_rules! archived_terms {
    ($table:literal) => {
        concat!(
            "DELETE FROM ",
            $table,
            " WHERE catalog_item_id = $1
       AND EXISTS (SELECT 1 FROM discovery_search_catalog_items
         WHERE catalog_item_id = $1 AND status = 'archived' AND updated_at = $2)"
        )
    };
}
pub(super) const ARCHIVED_TERMS: &str = archived_terms!("discovery_search_item_identity_terms");
pub(super) const SHADOW_ARCHIVED_TERMS: &str =
    archived_terms!("discovery_search_item_identity_terms_rebuild");

pub(super) const REPAIR: &str = "UPDATE discovery_search_catalog_items
       SET category_ids = $2
       WHERE catalog_item_id = $1
         AND updated_at = $3";

// The written columns and what a conflict replaces, shared by the statement for
// one row and the one for a slice. The document's 35 binds keep this order.
macro_rules! insert_into {
    ($table:literal) => {
        concat!(
            "INSERT INTO ",
            $table,
            " (
      catalog_item_id,
      slug,
      language_code,
      title_i18n,
      title,
      subtitle_i18n,
      subtitle,
      display_badges,
      description_i18n,
      description,
      blueprint_id,
      blueprint_name,
      status,
      category_names,
      category_slugs,
      tags,
      field_values_text,
      field_filter_values,
      reference_filter_values,
      dimension_filter_values,
      image_urls,
      product_asset_sets,
      image_fallback,
      set_code,
      card_number,
      search_text,
      search_text_simple,
      embedded_text_hash,
      updated_at
    )"
        )
    };
}
macro_rules! replacing {
    ($table:literal) => {
        concat!(
            "    ON CONFLICT (catalog_item_id) DO UPDATE SET
      slug = EXCLUDED.slug,
      language_code = EXCLUDED.language_code,
      title_i18n = EXCLUDED.title_i18n,
      title = EXCLUDED.title,
      subtitle_i18n = EXCLUDED.subtitle_i18n,
      subtitle = EXCLUDED.subtitle,
      display_badges = EXCLUDED.display_badges,
      description_i18n = EXCLUDED.description_i18n,
      description = EXCLUDED.description,
      blueprint_id = EXCLUDED.blueprint_id,
      blueprint_name = EXCLUDED.blueprint_name,
      status = EXCLUDED.status,
      category_names = EXCLUDED.category_names,
      category_slugs = EXCLUDED.category_slugs,
      tags = EXCLUDED.tags,
      field_values_text = EXCLUDED.field_values_text,
      field_filter_values = EXCLUDED.field_filter_values,
      reference_filter_values = EXCLUDED.reference_filter_values,
      dimension_filter_values = EXCLUDED.dimension_filter_values,
      image_urls = EXCLUDED.image_urls,
      product_asset_sets = EXCLUDED.product_asset_sets,
      image_fallback = EXCLUDED.image_fallback,
      set_code = EXCLUDED.set_code,
      card_number = EXCLUDED.card_number,
      search_text = EXCLUDED.search_text,
      search_text_simple = EXCLUDED.search_text_simple,
      search_embedding = CASE
        WHEN ",
            $table,
            ".embedded_text_hash IS NOT DISTINCT FROM EXCLUDED.embedded_text_hash
          THEN ",
            $table,
            ".search_embedding
        ELSE NULL
      END,
      embedding_model = CASE
        WHEN ",
            $table,
            ".embedded_text_hash IS NOT DISTINCT FROM EXCLUDED.embedded_text_hash
          THEN ",
            $table,
            ".embedding_model
        ELSE NULL
      END,
      embedding_updated_at = CASE
        WHEN ",
            $table,
            ".embedded_text_hash IS NOT DISTINCT FROM EXCLUDED.embedded_text_hash
          THEN ",
            $table,
            ".embedding_updated_at
        ELSE NULL
      END,
      embedded_text_hash = EXCLUDED.embedded_text_hash,
      updated_at = EXCLUDED.updated_at
    WHERE EXISTS (
      SELECT 1
      FROM discovery_search_catalog_items AS source_item
      WHERE source_item.catalog_item_id = EXCLUDED.catalog_item_id
        AND date_trunc('milliseconds', source_item.updated_at)
          = date_trunc('milliseconds', EXCLUDED.updated_at)
    )"
        )
    };
}
macro_rules! upsert {
    ($table:literal) => {
        concat!(insert_into!($table), " VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25,
      setweight(to_tsvector('english', $26), 'A') ||
        setweight(to_tsvector('english', $27), 'B') ||
        setweight(to_tsvector('english', $28), 'C') ||
        setweight(to_tsvector('english', $29), 'D'),
      setweight(to_tsvector('simple', $30), 'A') ||
        setweight(to_tsvector('simple', $31), 'B') ||
        setweight(to_tsvector('simple', $32), 'C') ||
        setweight(to_tsvector('simple', $33), 'D'),
      $34,
      $35)
", replacing!($table))
    };
}
pub(super) const UPSERT: &str = upsert!("discovery_search_items");
pub(super) const SHADOW_UPSERT: &str = upsert!("discovery_search_items_rebuild");

/// A slice's documents, one array for each of `UPSERT`'s binds, written in the
/// slice's order. Returns the rows the source guard let through.
pub(super) const SLICE_UPSERT: &str = concat!(insert_into!("discovery_search_items"), "
    SELECT
      document.catalog_item_id,
      document.slug,
      document.language_code,
      document.title_i18n::jsonb,
      document.title,
      document.subtitle_i18n::jsonb,
      document.subtitle,
      document.display_badges::jsonb,
      document.description_i18n::jsonb,
      document.description,
      document.blueprint_id,
      document.blueprint_name,
      document.status,
      document.category_names::jsonb,
      document.category_slugs::jsonb,
      document.tags::jsonb,
      document.field_values_text,
      document.field_filter_values::jsonb,
      document.reference_filter_values::jsonb,
      document.dimension_filter_values::jsonb,
      document.image_urls::jsonb,
      document.product_asset_sets::jsonb,
      document.image_fallback::jsonb,
      document.set_code,
      document.card_number,
      setweight(to_tsvector('english', document.english_a), 'A') ||
        setweight(to_tsvector('english', document.english_b), 'B') ||
        setweight(to_tsvector('english', document.english_c), 'C') ||
        setweight(to_tsvector('english', document.english_d), 'D'),
      setweight(to_tsvector('simple', document.simple_a), 'A') ||
        setweight(to_tsvector('simple', document.simple_b), 'B') ||
        setweight(to_tsvector('simple', document.simple_c), 'C') ||
        setweight(to_tsvector('simple', document.simple_d), 'D'),
      document.embedded_text_hash,
      document.updated_at::timestamptz
    FROM unnest(
      $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[],
      $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[],
      $15::text[], $16::text[], $17::text[], $18::text[], $19::text[], $20::text[], $21::text[],
      $22::text[], $23::text[], $24::text[], $25::text[], $26::text[], $27::text[], $28::text[],
      $29::text[], $30::text[], $31::text[], $32::text[], $33::text[], $34::text[], $35::text[]
    ) WITH ORDINALITY AS document(
      catalog_item_id, slug, language_code, title_i18n, title,
      subtitle_i18n, subtitle, display_badges, description_i18n, description,
      blueprint_id, blueprint_name, status, category_names, category_slugs,
      tags, field_values_text, field_filter_values, reference_filter_values, dimension_filter_values,
      image_urls, product_asset_sets, image_fallback, set_code, card_number,
      english_a, english_b, english_c, english_d, simple_a,
      simple_b, simple_c, simple_d, embedded_text_hash, updated_at,
      place
    )
    ORDER BY document.place
", replacing!("discovery_search_items"), "
    RETURNING catalog_item_id");

macro_rules! terms {
    ($table:literal) => {
        concat!(
            "WITH removed AS (
         DELETE FROM ",
            $table,
            "
         WHERE catalog_item_id = $1 AND term <> ALL($2::text[])
       )
       INSERT INTO ",
            $table,
            " (catalog_item_id, term)
       SELECT $1, unnest($2::text[])
       ON CONFLICT (catalog_item_id, term) DO NOTHING"
        )
    };
}
pub(super) const TERMS: &str = terms!("discovery_search_item_identity_terms");
pub(super) const SHADOW_TERMS: &str = terms!("discovery_search_item_identity_terms_rebuild");

/// `TERMS` for the items in $1, whose terms are the pairs of $2 and $3.
pub(super) const SLICE_TERMS: &str = "WITH wanted AS MATERIALIZED (
         SELECT catalog_item_id, term FROM unnest($2::text[], $3::text[]) AS pair(catalog_item_id, term)
       ), removed AS (
         DELETE FROM discovery_search_item_identity_terms AS stored
         WHERE stored.catalog_item_id = ANY($1::text[])
           AND NOT EXISTS (
             SELECT 1 FROM wanted
             WHERE wanted.catalog_item_id = stored.catalog_item_id AND wanted.term = stored.term
           )
       )
       INSERT INTO discovery_search_item_identity_terms (catalog_item_id, term)
       SELECT catalog_item_id, term FROM wanted
       ON CONFLICT (catalog_item_id, term) DO NOTHING";

/// `lockSearchIndexMarketSignals`: the market and search projections both take
/// it before writing a live item's market signals, the search projection before
/// it writes the row.
pub(super) const MARKET_LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended('discovery-search-market-signals:' || $1::text, 0))";

/// `refreshSearchIndexMarketSignals` on the live table: one item's lowest price
/// and buyer-visible stock, after a live upsert wrote its row.
pub(super) const MARKET: &str = "UPDATE discovery_search_items AS item
     SET lowest_price_amount = market.lowest_price_amount,
         lowest_price_currency_code = market.lowest_price_currency_code,
         visible_quantity = market.visible_quantity
     FROM (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ))::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = $1
         AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0
     ) AS market
     WHERE item.catalog_item_id = $1
       AND (item.lowest_price_amount, item.lowest_price_currency_code, item.visible_quantity)
         IS DISTINCT FROM (market.lowest_price_amount, market.lowest_price_currency_code, market.visible_quantity)";

/// `MARKET_LOCK` for each item of a slice, in the slice's order.
pub(super) const SLICE_LOCKS: &str = "SELECT pg_advisory_xact_lock(hashtextextended('discovery-search-market-signals:' || item.id, 0))
     FROM (SELECT id FROM unnest($1::text[]) WITH ORDINALITY AS listed(id, place) ORDER BY place) AS item";

/// `MARKET` for each item of a slice.
pub(super) const SLICE_MARKET: &str = "UPDATE discovery_search_items AS item
     SET lowest_price_amount = market.lowest_price_amount,
         lowest_price_currency_code = market.lowest_price_currency_code,
         visible_quantity = market.visible_quantity
     FROM unnest($1::text[]) AS target(catalog_item_id)
     CROSS JOIN LATERAL (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ))::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = target.catalog_item_id
         AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0
     ) AS market
     WHERE item.catalog_item_id = target.catalog_item_id
       AND (item.lowest_price_amount, item.lowest_price_currency_code, item.visible_quantity)
         IS DISTINCT FROM (market.lowest_price_amount, market.lowest_price_currency_code, market.visible_quantity)";

pub(super) const ITEM_SLUG: &str =
    "SELECT slug FROM discovery_search_catalog_items WHERE catalog_item_id = $1";

pub(super) const DISPLAY: &str = "UPDATE discovery_search_catalog_items
     SET slug = $2,
         language_code = $3,
         title_i18n = $4,
         title = $5,
         subtitle_i18n = $6,
         subtitle = $7,
         display_badges = $8,
         updated_at = $9
     WHERE catalog_item_id = $1";

pub(super) const DROP_ALIASES: &str = "UPDATE discovery_search_catalog_items
       SET resolved_aliases = COALESCE(resolved_aliases, '{}'::jsonb) - $2,
           updated_at = $3
       WHERE catalog_item_id = $1";

pub(super) const ALIASES: &str = "UPDATE discovery_search_catalog_items
       SET resolved_aliases = COALESCE(resolved_aliases, '{}'::jsonb) || jsonb_build_object($2::text, $3::jsonb),
           updated_at = $4
       WHERE catalog_item_id = $1";

/// What a Category's items show of it.
pub(super) const CATEGORY_SHOWN: &str = "SELECT slug, name, status
     FROM discovery_search_catalog_categories
     WHERE category_id = $1";

/// A Blueprint whose rules allow the option, whichever Dimension the rule is of.
pub(super) const ALLOWING: &str = "SELECT blueprint_id
     FROM discovery_search_catalog_blueprint_dimensions
     WHERE allowed_option_ids ? $1
     LIMIT 1";

/// The option, if it is stored with everything `OPTIONS` reads of it as given.
pub(super) const OPTION_SHOWN: &str = "SELECT option_id
     FROM discovery_search_catalog_dimension_options
     WHERE option_id = $1 AND dimension_id = $2 AND label = $3 AND display_order = $4
       AND numeric_value IS NOT DISTINCT FROM $5 AND status = $6";

pub(super) const CATEGORY_SLUG: &str =
    "SELECT slug FROM discovery_search_catalog_categories WHERE category_id = $1";

pub(super) const DESCRIPTION: &str = "UPDATE discovery_search_catalog_items
    SET description_i18n = $1::jsonb, description = $2, updated_at = $3
    WHERE catalog_item_id = $4";

pub(super) const ASSIGN_BLUEPRINT: &str = "UPDATE discovery_search_catalog_items
    SET blueprint_id = $1, updated_at = $2
    WHERE catalog_item_id = $3";

pub(super) const ITEM_STATUS: &str = "UPDATE discovery_search_catalog_items
    SET status = $1, updated_at = $2
    WHERE catalog_item_id = $3";

pub(super) const TAGS: &str = "UPDATE discovery_search_catalog_items
    SET tags = $1::jsonb, updated_at = $2
    WHERE catalog_item_id = $3";

pub(super) const IMAGES: &str = "UPDATE discovery_search_catalog_items
    SET image_urls = $1::jsonb, updated_at = $2
    WHERE catalog_item_id = $3";

pub(super) const ASSETS: &str = "UPDATE discovery_search_catalog_items
    SET product_asset_sets = $1::jsonb, updated_at = $2
    WHERE catalog_item_id = $3";

pub(super) const FALLBACK: &str = "UPDATE discovery_search_catalog_items
    SET image_fallback = $1, updated_at = $2
    WHERE catalog_item_id = $3";

pub(super) const REFERENCE_SLUG: &str = "SELECT slug
    FROM discovery_search_catalog_reference_records
    WHERE reference_record_id = $1";

pub(super) const DELETE_RULES: &str = "DELETE
    FROM discovery_search_catalog_blueprint_dimensions
    WHERE blueprint_id = $1";

pub(super) const REFERENCE_STATUS: &str = "UPDATE discovery_search_catalog_reference_records
    SET status = $1, updated_at = $2
    WHERE reference_record_id = $3";

pub(super) const REORDER: &str = "UPDATE discovery_search_catalog_dimension_options
    SET display_order = $1, updated_at = $2
    WHERE dimension_id = $3 AND option_id = $4";

pub(super) const RELATED: &str = "SELECT DISTINCT reference_record_id
    FROM discovery_search_catalog_reference_records, jsonb_array_elements(relationships) AS relationship
    WHERE relationship->>'referenceId' = ANY($1::text[])";

pub(super) const REFERENCING: &str = "SELECT DISTINCT catalog_item_id
    FROM discovery_search_catalog_items, jsonb_array_elements(field_values) AS field_value
    WHERE field_value->'value'->>'referenceId' = $1 OR field_value->'value'->>'reference_record_id' = $1";

pub(super) const BY_BLUEPRINT: &str = "SELECT catalog_item_id AS catalog_item_id
    FROM discovery_search_catalog_items
    WHERE blueprint_id = $1";

pub(super) const BY_FIELD: &str = "SELECT catalog_item_id AS catalog_item_id
    FROM discovery_search_catalog_items
    WHERE field_values @> $1::jsonb";

pub(super) const BY_DIMENSION: &str = "SELECT DISTINCT item.catalog_item_id AS catalog_item_id
    FROM discovery_search_catalog_items AS item
    INNER JOIN discovery_search_catalog_blueprint_dimensions AS rule ON rule.blueprint_id = item.blueprint_id
    WHERE rule.dimension_id = $1";

pub(super) const LISTED_BY_BLUEPRINT: &str = "SELECT catalog_item_id, blueprint_id
    FROM discovery_search_catalog_items
    WHERE blueprint_id = $1";

pub(super) const LISTED_BY_DIMENSION: &str = "SELECT item.catalog_item_id, item.blueprint_id
    FROM discovery_search_catalog_items AS item
    WHERE item.blueprint_id IN (
      SELECT rule.blueprint_id FROM discovery_search_catalog_blueprint_dimensions AS rule WHERE rule.dimension_id = $1
    )";

/// Each item's row takes the list of its Blueprint. A row that has it already is not
/// written again. A price or a vector written meanwhile stands: no other column is named.
pub(super) const LISTS: &str = "UPDATE discovery_search_items AS item
    SET dimension_filter_values = given.list
    FROM (
      SELECT listed.catalog_item_id, blueprint.list::jsonb AS list
      FROM unnest($1::text[], $2::text[]) AS listed(catalog_item_id, blueprint_id)
      INNER JOIN unnest($3::text[], $4::text[]) AS blueprint(blueprint_id, list)
        ON blueprint.blueprint_id = listed.blueprint_id
    ) AS given
    WHERE item.catalog_item_id = given.catalog_item_id
      AND item.dimension_filter_values IS DISTINCT FROM given.list";

/// A Blueprint, if it is stored with this name.
pub(super) const BLUEPRINT_SHOWN: &str = "SELECT blueprint_id
    FROM discovery_search_catalog_blueprints
    WHERE blueprint_id = $1 AND name = $2";

pub(super) const BY_CATEGORY: &str = "SELECT catalog_item_id AS catalog_item_id
    FROM discovery_search_catalog_items
    WHERE category_ids @> $1::jsonb";

pub(super) const REFERENCES: &str =
    "SELECT reference_record_id, type_key, key, name, attributes, relationships, status
    FROM discovery_search_catalog_reference_records
    WHERE reference_record_id = ANY($1)";

pub(super) const BLUEPRINT_NAMES: &str = "SELECT blueprint_id AS id, name AS name
    FROM discovery_search_catalog_blueprints
    WHERE blueprint_id = ANY($1)";
