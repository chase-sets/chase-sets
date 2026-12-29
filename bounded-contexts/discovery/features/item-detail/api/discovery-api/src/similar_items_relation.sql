WITH discovery_similar_items_reader AS NOT MATERIALIZED (
SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       category_slugs, category_names, search_embedding,
       CASE WHEN discovery_search_items.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(discovery_search_items.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END AS card_variant
FROM public.discovery_search_items
WHERE status = 'active'
)
