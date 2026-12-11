WITH startable_listing AS (
       SELECT
         listing.listing_id,
         listing.listing_slug,
         listing.product_slug,
         listing.account_id,
         listing.catalog_catalog_item_id,
         listing.product_id,
         listing.item_title,
         listing.item_subtitle,
         listing.selected_options,
         listing.product_summary,
         listing.graded_card,
         listing.ship_from_code,
         listing.price_amount,
         listing.price_currency_code,
         listing.listing_stream_version,
         listing.shipping_allowance_percentage_bps,
         listing.max_units_per_order,
         listing.max_units_per_day,
         listing.max_units_per_customer_account,
         listing.status,
         account.seller_slug,
         account.seller_display_name,
         account.average_rating_as_seller::text AS seller_average_rating,
         COALESCE(account.rating_count_as_seller, 0)::integer AS seller_review_count,
         COALESCE(account.badges, '[]'::jsonb) AS seller_badges,
         account.founder_number AS seller_founder_number,
         COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
         LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) AS visible_quantity,
         CASE WHEN listing.price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$' THEN listing.price_amount::numeric END AS listing_price_key,
         listing.created_at::text AS created_at,
         CASE WHEN isfinite(listing.created_at)
           THEN floor(EXTRACT(EPOCH FROM listing.created_at) * 1000)::bigint END AS rank_created_at_ms,
         listing.updated_at::text AS updated_at
       FROM discovery_market_listings AS listing
       LEFT JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = $1
         AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0
     )
     SELECT
       listing_id,
       listing_slug,
       product_slug,
       account_id,
       catalog_catalog_item_id,
       product_id,
       item_title,
       item_subtitle,
       selected_options,
       product_summary,
       graded_card,
       ship_from_code,
       price_amount,
       price_currency_code,
       listing_stream_version,
       shipping_allowance_percentage_bps,
       max_units_per_order,
       max_units_per_day,
       max_units_per_customer_account,
       status,
       seller_slug,
       seller_display_name,
       seller_average_rating,
       seller_review_count,
       seller_badges,
       seller_at_capacity,
       visible_quantity,
       created_at,
       rank_created_at_ms,
       updated_at
     FROM startable_listing
     WHERE visible_quantity > 0
     ORDER BY price_currency_code ASC, listing_price_key ASC NULLS LAST, created_at ASC, listing_id ASC
     LIMIT 25
