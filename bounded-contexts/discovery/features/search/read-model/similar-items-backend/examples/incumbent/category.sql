SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       (SELECT nullif(btrim(jsonb_path_query_first(printed.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') FROM discovery_search_items AS printed WHERE printed.catalog_item_id = discovery_search_items.catalog_item_id) AS card_variant
FROM discovery_search_items
WHERE status = 'active'
  AND catalog_item_id <> $1
  AND (category_slugs ?| $2::text[] OR category_names ?| $3::text[])
ORDER BY title ASC, catalog_item_id ASC
LIMIT $4
