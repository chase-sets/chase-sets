SELECT catalog_item_id, category_names, category_slugs, search_embedding::text AS search_embedding
FROM public.discovery_similar_items_reader
WHERE (catalog_item_id = $1 OR slug = $1)
ORDER BY (catalog_item_id = $1) DESC
LIMIT 1
