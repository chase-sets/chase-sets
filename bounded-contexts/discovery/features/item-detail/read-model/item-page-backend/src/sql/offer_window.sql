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
       account.seller_slug AS buyer_slug,
       account.seller_display_name AS buyer_display_name,
       account.average_rating_as_buyer::text AS buyer_average_rating,
       COALESCE(account.rating_count_as_buyer, 0)::integer AS buyer_review_count,
       offer.created_at::text AS created_at,
       CASE WHEN isfinite(offer.created_at)
         THEN floor(EXTRACT(EPOCH FROM offer.created_at) * 1000)::bigint END AS rank_created_at_ms,
       offer.updated_at::text AS updated_at
     FROM discovery_offer_demand_matches AS offer
     LEFT JOIN discovery_market_accounts AS account
       ON account.account_id = offer.buyer_account_id
     WHERE offer.catalog_catalog_item_id = $1
       AND offer.status = 'submitted'
           AND offer.price_currency_code IS NOT NULL
           AND offer.offer_stream_version > 0
           AND account.status = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM discovery_buyer_offer_standing AS standing
             WHERE standing.account_id = offer.buyer_account_id AND standing.offers_away
           )
     ORDER BY
       offer.price_currency_code ASC,
       CASE WHEN offer.price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$' THEN offer.price_amount::numeric END DESC NULLS LAST,
       offer.quantity_requested DESC,
       offer.created_at ASC,
       offer.offer_id ASC
     LIMIT 25
