WITH seller_listing AS (
       SELECT
         offer.offer_id,
         listing.listing_id,
         listing.price_amount AS listing_price_amount,
         listing.price_currency_code AS listing_price_currency_code,
         listing.listing_stream_version AS listing_stream_version,
         LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) AS seller_available_quantity
       FROM discovery_offer_demand_matches AS offer
       INNER JOIN LATERAL (
         SELECT listing.*
         FROM discovery_market_listings AS listing
         INNER JOIN discovery_market_accounts AS seller
           ON seller.account_id = listing.account_id
         WHERE listing.account_id = $1
           AND listing.catalog_catalog_item_id = $2
           AND listing.product_id = offer.product_id
           AND offer.price_currency_code IS NOT NULL
           AND listing.price_currency_code = offer.price_currency_code
           AND listing.status = 'active'
           AND seller.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND seller.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0
         ORDER BY
           CASE WHEN listing.price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$' THEN listing.price_amount::numeric END ASC NULLS LAST,
           listing.created_at ASC,
           listing.listing_id ASC
         LIMIT 1
       ) AS listing ON true
       INNER JOIN discovery_market_accounts AS buyer
         ON buyer.account_id = offer.buyer_account_id
       WHERE offer.catalog_catalog_item_id = $2
         AND offer.status = 'submitted'
           AND offer.price_currency_code IS NOT NULL
           AND offer.offer_stream_version > 0
           AND buyer.status = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM discovery_buyer_offer_standing AS standing
             WHERE standing.account_id = offer.buyer_account_id AND standing.offers_away
           )
     )
     SELECT
       offer.offer_id,
       offer.buyer_account_id,
       buyer.seller_display_name AS buyer_display_name,
       offer.catalog_catalog_item_id,
       offer.product_id,
       offer.item_title,
       offer.item_subtitle,
       offer.selected_options,
       offer.product_summary,
       offer.price_amount,
       offer.price_currency_code,
       offer.offer_stream_version,
       seller_listing.listing_price_amount,
       seller_listing.listing_price_currency_code,
       seller_listing.listing_stream_version,
       offer.quantity_requested,
       offer.status,
       offer.accepted_seller_account_id,
       offer.accepted_at::text AS accepted_at,
       buyer.seller_slug AS buyer_slug,
       buyer.average_rating_as_buyer::text AS buyer_average_rating,
       COALESCE(buyer.rating_count_as_buyer, 0)::integer AS buyer_review_count,
       COALESCE(seller_listing.seller_available_quantity, 0)::integer AS seller_available_quantity,
       (COALESCE(seller_listing.seller_available_quantity, 0) >= offer.quantity_requested)::boolean AS can_fulfill,
       EXISTS (
         SELECT 1
         FROM discovery_item_detail_sell_list_lines AS line
         WHERE line.seller_account_id = $1
           AND line.line_type = 'selected-offer'
           AND line.offer_id = offer.offer_id
       ) AS in_sell_list,
       CASE WHEN isfinite(offer.created_at) THEN floor(EXTRACT(EPOCH FROM offer.created_at) * 1000)::bigint END AS rank_created_at_ms,
       offer.created_at::text AS created_at,
       offer.updated_at::text AS updated_at
     FROM discovery_offer_demand_matches AS offer
     INNER JOIN seller_listing
       ON seller_listing.offer_id = offer.offer_id
     LEFT JOIN discovery_market_accounts AS buyer
       ON buyer.account_id = offer.buyer_account_id
     ORDER BY
       offer.price_currency_code ASC,
       CASE WHEN offer.price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$' THEN offer.price_amount::numeric END DESC NULLS LAST,
       offer.quantity_requested DESC,
       offer.created_at ASC,
       offer.offer_id ASC
