SELECT
       page.catalog_item_id,
       page.slug,
       page.language_code,
       page.title_i18n,
       page.title,
       page.subtitle_i18n,
       page.subtitle,
       page.display_badges,
       page.description_i18n,
       page.description,
       page.blueprint_id,
       page.blueprint,
       page.status,
       page.field_values,
       page.categories,
       page.tags,
       page.image_urls,
       page.product_asset_sets,
       page.image_fallback,
       page.product_schema,
       page.updated_at::text AS updated_at
     FROM (
       SELECT * FROM public.discovery_item_page_reader_pages WHERE catalog_item_id = $1
       UNION ALL
       SELECT * FROM public.discovery_item_page_reader_pages WHERE slug = $1 AND slug <> ''
       UNION ALL
       SELECT target.* FROM public.discovery_item_page_reader_aliases AS alias
       JOIN public.discovery_item_page_reader_pages AS target ON target.catalog_item_id = alias.catalog_item_id
       WHERE alias.slug = $1
     ) AS page
     ORDER BY
       (page.slug = $1) DESC,
       (page.catalog_item_id = $1) DESC
     LIMIT 1
