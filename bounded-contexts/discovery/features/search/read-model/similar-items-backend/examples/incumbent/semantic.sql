SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback,
       -(search_embedding <#> $1::halfvec(1024)) AS semantic_similarity,
       (category_slugs ?| $3::text[] OR category_names ?| $4::text[]) AS same_category
FROM discovery_search_items
WHERE status = 'active'
  AND catalog_item_id <> $2
  AND search_embedding IS NOT NULL
ORDER BY search_embedding <#> $1::halfvec(1024), title ASC, catalog_item_id ASC
LIMIT $5
