SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       -(search_embedding <#> $1::halfvec(1024)) AS semantic_similarity,
       (category_slugs ?| $3::text[] OR category_names ?| $4::text[]) AS same_category,
       (SELECT CASE WHEN printed.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(printed.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END FROM discovery_search_items AS printed WHERE printed.catalog_item_id = discovery_search_items.catalog_item_id) AS card_variant
FROM discovery_search_items
WHERE status = 'active'
  AND catalog_item_id <> $2
  AND search_embedding IS NOT NULL
ORDER BY search_embedding <#> $1::halfvec(1024), title ASC, catalog_item_id ASC
LIMIT $5
