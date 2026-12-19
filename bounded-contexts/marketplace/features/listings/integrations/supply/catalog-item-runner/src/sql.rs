//! The incumbent's own statements besides the shared mirror's, as
//! `supply-projection.ts` and `measure-publication-staging.ts` write them;
//! `tests.rs` re-derives each one from those sources.

/// The replacement handler's write: the item's snapshots become the products given.
pub const REPLACE_MEASURES: &str = r#"UPDATE marketplace_catalog_items
         SET product_measure_snapshots = $2,
             updated_at = $3
         WHERE catalog_item_id = $1"#;

/// `catalog.catalog-item.category-assigned`.
pub const ASSIGN_CATEGORY: &str = r#"UPDATE marketplace_catalog_items
            SET category_ids = (
                  SELECT COALESCE(jsonb_agg(category_id ORDER BY category_id), '[]'::jsonb)
                    FROM (
                      SELECT DISTINCT category_id
                        FROM jsonb_array_elements_text(category_ids || jsonb_build_array($2::text)) category(category_id)
                    ) categories
                ),
                updated_at = $3
          WHERE catalog_item_id = $1"#;

/// `catalog.catalog-item.category-removed`.
pub const REMOVE_CATEGORY: &str = r#"UPDATE marketplace_catalog_items
            SET category_ids = COALESCE(
                  (SELECT jsonb_agg(value ORDER BY value)
                     FROM jsonb_array_elements_text(category_ids) category(value)
                    WHERE value <> $2),
                  '[]'::jsonb
                ),
                updated_at = $3
          WHERE catalog_item_id = $1"#;

/// `catalog.category.created`.
pub const CREATE_CATEGORY: &str = r#"INSERT INTO marketplace_catalog_categories (category_id, name, status, updated_at)
         VALUES ($1, $2, 'draft', $3)
         ON CONFLICT (category_id) DO UPDATE SET name = EXCLUDED.name, updated_at = EXCLUDED.updated_at"#;

/// `catalog.category.revised`.
pub const REVISE_CATEGORY: &str = r#"UPDATE marketplace_catalog_categories SET name = $2, updated_at = $3 WHERE category_id = $1"#;

/// `catalog.category.published`.
pub const PUBLISH_CATEGORY: &str = r#"UPDATE marketplace_catalog_categories SET status = 'active', updated_at = $2 WHERE category_id = $1"#;

/// `catalog.category.deprecated`.
pub const DEPRECATE_CATEGORY: &str = r#"UPDATE marketplace_catalog_categories SET status = 'deprecated', updated_at = $2 WHERE category_id = $1"#;

/// `catalog.category.archived`.
pub const ARCHIVE_CATEGORY: &str = r#"UPDATE marketplace_catalog_categories SET status = 'archived', updated_at = $2 WHERE category_id = $1"#;

/// `stageProductMeasurePublicationPart`: one row back, or the incumbent throws "conflicting staged part".
pub const STAGE: &str = r#"INSERT INTO event_projection_measure_publication_parts (checkpoint_key, stream_id, stream_version, payload)
     VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (checkpoint_key, stream_id, stream_version) DO UPDATE
       SET payload = EXCLUDED.payload
       WHERE event_projection_measure_publication_parts.payload = EXCLUDED.payload
     RETURNING stream_version"#;

/// `purgeProductMeasurePublicationParts`.
pub const PURGE: &str = r#"DELETE FROM event_projection_measure_publication_parts
     WHERE checkpoint_key = $1 AND stream_id = $2 AND stream_version <= $3"#;

/// `takeProductMeasurePublication`'s read of the staged parts.
pub const TAKE: &str = r#"SELECT stream_version, payload FROM event_projection_measure_publication_parts
     WHERE checkpoint_key = $1 AND stream_id = $2 AND stream_version >= $3 AND stream_version < $4
     ORDER BY stream_version"#;

/// `resetProductMeasurePublicationParts`, the group's own reset.
pub const RESET_PARTS: &str =
    r#"DELETE FROM event_projection_measure_publication_parts WHERE checkpoint_key = $1"#;
