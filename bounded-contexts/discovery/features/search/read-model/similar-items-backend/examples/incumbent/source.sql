SELECT catalog_item_id, category_names, category_slugs, search_embedding::text AS search_embedding
FROM discovery_search_items
WHERE status = 'active'
  AND (catalog_item_id = $1 OR slug = $1)
ORDER BY (catalog_item_id = $1) DESC
LIMIT 1
