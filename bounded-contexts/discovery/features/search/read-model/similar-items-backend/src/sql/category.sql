SELECT catalog_item_id, slug, title, subtitle, image_urls, product_asset_sets, image_fallback
FROM public.discovery_similar_items_reader
WHERE catalog_item_id <> $1
  AND (category_slugs ?| $2::text[] OR category_names ?| $3::text[])
ORDER BY title ASC, catalog_item_id ASC
LIMIT $4
