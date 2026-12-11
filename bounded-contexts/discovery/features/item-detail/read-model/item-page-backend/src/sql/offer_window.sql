SELECT
       offer.offer_id,
       offer.buyer_account_id,
       offer.catalog_catalog_item_id,
       offer.product_id,
       offer.item_title,
       offer.item_subtitle,
       offer.selected_options,
       offer.product_summary,
       offer.price_amount,
       offer.price_currency_code,
       offer.offer_stream_version,
       offer.quantity_requested,
       offer.status,
       offer.accepted_seller_account_id,
       offer.accepted_at::text AS accepted_at,
       offer.buyer_slug,
       offer.buyer_display_name,
       offer.buyer_average_rating,
       offer.buyer_review_count,
       offer.created_at::text AS created_at,
       CASE WHEN isfinite(offer.created_at)
         THEN floor(EXTRACT(EPOCH FROM offer.created_at) * 1000)::bigint END AS rank_created_at_ms,
       offer.updated_at::text AS updated_at
     FROM public.discovery_item_page_reader_offers AS offer
     WHERE offer.catalog_catalog_item_id = $1
     ORDER BY
       offer.price_currency_code ASC,
       CASE WHEN offer.price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$' THEN offer.price_amount::numeric END DESC NULLS LAST,
       offer.quantity_requested DESC,
       offer.created_at ASC,
       offer.offer_id ASC
     LIMIT 25
