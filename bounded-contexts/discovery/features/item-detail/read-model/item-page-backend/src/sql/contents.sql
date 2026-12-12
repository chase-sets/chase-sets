SELECT
       line.line_id,
       line.container_catalog_item_id,
       line.container_selected_options,
       line.container_product_id,
       container.slug AS container_slug,
       container.title AS container_title,
       container.subtitle AS container_subtitle,
       container.status AS container_status,
       container.image_urls AS container_image_urls,
       container.product_asset_sets AS container_product_asset_sets,
       container.image_fallback AS container_image_fallback,
       line.contained_catalog_item_id,
       line.contained_selected_options,
       line.contained_product_id,
       contained.slug AS contained_slug,
       contained.title AS contained_title,
       contained.subtitle AS contained_subtitle,
       contained.status AS contained_status,
       contained.image_urls AS contained_image_urls,
       contained.product_asset_sets AS contained_product_asset_sets,
       contained.image_fallback AS contained_image_fallback,
       line.quantity,
       line.content_type_id,
       line.content_type_display_name::text AS content_type_display_name,
       line.inclusion_policy_id,
       line.inclusion_policy_display_name::text AS inclusion_policy_display_name,
       line.resolution_status,
       line.target_lifecycle_status,
       line.updated_at::text AS updated_at
     FROM public.discovery_item_page_reader_content_lines AS line
     LEFT JOIN public.discovery_item_page_reader_pages AS container
       ON container.catalog_item_id = line.container_catalog_item_id
     LEFT JOIN public.discovery_item_page_reader_pages AS contained
       ON contained.catalog_item_id = line.contained_catalog_item_id
     WHERE line.container_catalog_item_id = $1
     ORDER BY line.content_type_id ASC, line.line_id ASC
