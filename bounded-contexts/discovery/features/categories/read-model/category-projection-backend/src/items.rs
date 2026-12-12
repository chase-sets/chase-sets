pub(crate) const CREATE: &str =
    "INSERT INTO discovery_category_catalog_items (catalog_item_id, updated_at)
    VALUES ($1, $2) ON CONFLICT (catalog_item_id) DO UPDATE SET updated_at = EXCLUDED.updated_at";
pub(crate) const ASSIGN: &str = "UPDATE discovery_category_catalog_items
    SET category_ids = category_ids || jsonb_build_array($1::text), updated_at = $2 WHERE catalog_item_id = $3";
pub(crate) const REMOVE: &str = "UPDATE discovery_category_catalog_items SET category_ids =
    (SELECT COALESCE(jsonb_agg(value ORDER BY ordinal), '[]'::jsonb)
     FROM jsonb_array_elements(category_ids) WITH ORDINALITY AS candidate(value, ordinal)
     WHERE value <> to_jsonb($1::text)), updated_at = $2 WHERE catalog_item_id = $3";
pub(crate) const STATUS: &str = "UPDATE discovery_category_catalog_items SET status = $1,
    updated_at = $2 WHERE catalog_item_id = $3";
