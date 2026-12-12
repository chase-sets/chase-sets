SELECT
           listing.*,
           item.slug AS catalog_item_slug,
           account.seller_slug,
           account.seller_display_name,
           account.seller_listing_availability_status,
           account.seller_listing_availability_reason_category,
           account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
           account.average_rating_as_seller::text AS seller_average_rating,
           COALESCE(account.rating_count_as_seller, 0)::integer AS seller_review_count,
           LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) AS visible_quantity
         FROM discovery_market_listings AS listing
         LEFT JOIN discovery_item_detail_pages AS item
           ON item.catalog_item_id = listing.catalog_catalog_item_id
         LEFT JOIN discovery_market_accounts AS account
           ON account.account_id = listing.account_id
         WHERE listing.listing_id = $1
           AND listing.account_id = $2
           AND listing.catalog_catalog_item_id = $3
           AND listing.status IN ('draft', 'active', 'paused')
         LIMIT 1
