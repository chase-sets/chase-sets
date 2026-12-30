WITH discovery_similar_items_reader AS NOT MATERIALIZED (
SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       category_slugs, category_names, search_embedding,
       nullif(btrim(jsonb_path_query_first(discovery_search_items.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') AS card_variant
FROM public.discovery_search_items
WHERE status = 'active'
)
