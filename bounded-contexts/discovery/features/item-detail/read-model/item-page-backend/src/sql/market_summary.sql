WITH startable_listing AS (
       SELECT
         listing.price_amount,
         listing.price_currency_code,
         LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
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
       CASE WHEN COUNT(DISTINCT price_currency_code) = 1
         THEN MIN(CASE WHEN price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$'
                       THEN price_amount::numeric END)::text ELSE NULL END AS lowest_price_amount,
       CASE WHEN COUNT(DISTINCT price_currency_code) = 1
         THEN MIN(price_currency_code) ELSE NULL END AS lowest_price_currency_code,
       COUNT(*)::integer AS active_listing_count,
       COALESCE(SUM(visible_quantity), 0)::integer AS total_visible_quantity
     FROM startable_listing
     WHERE visible_quantity > 0
