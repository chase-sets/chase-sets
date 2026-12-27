SELECT
       supply.item_id,
       supply.catalog_catalog_item_id,
       supply.product_id,
       item.title AS item_title,
       item.subtitle AS item_subtitle,
       supply.selected_options,
       listing.product_summary,
       location.name AS storage_location_name,
       location.ship_from_code,
       GREATEST(supply.total_quantity - COALESCE(holds.held_quantity, 0), 0)::integer AS available_quantity
     FROM discovery_market_supply_items AS supply
     INNER JOIN discovery_market_supply_locations AS location
       ON location.storage_location_id = supply.storage_location_id
      AND location.is_archived = false
     LEFT JOIN discovery_item_detail_pages AS item
       ON item.catalog_item_id = supply.catalog_catalog_item_id
     LEFT JOIN LATERAL (
       SELECT product_summary
       FROM discovery_market_listings AS listing
       WHERE listing.inventory_item_id = supply.item_id
       ORDER BY listing.updated_at DESC, listing.listing_id ASC
       LIMIT 1
     ) AS listing ON true
     LEFT JOIN LATERAL (
       SELECT SUM(hold.quantity)::integer AS held_quantity
       FROM discovery_market_supply_holds AS hold
       WHERE hold.item_id = supply.item_id
         AND hold.status = 'active'
     ) AS holds ON true
     WHERE supply.account_id = $1
       AND supply.catalog_catalog_item_id = $2
       AND supply.product_id IS NOT NULL
       AND GREATEST(supply.total_quantity - COALESCE(holds.held_quantity, 0), 0) > 0
     ORDER BY location.name ASC, supply.updated_at DESC, supply.item_id ASC
