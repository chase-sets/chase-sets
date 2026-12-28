SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       -(search_embedding <#> $1::halfvec(1024)) AS semantic_similarity,
       (category_slugs ?| $3::text[] OR category_names ?| $4::text[]) AS same_category,
       (SELECT printed.card_variant FROM public.discovery_similar_items_reader AS printed WHERE printed.catalog_item_id = discovery_similar_items_reader.catalog_item_id) AS card_variant
FROM public.discovery_similar_items_reader
WHERE catalog_item_id <> $2
  AND search_embedding IS NOT NULL
ORDER BY search_embedding <#> $1::halfvec(1024), title ASC, catalog_item_id ASC
LIMIT $5
