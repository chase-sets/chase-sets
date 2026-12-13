SELECT EXISTS (
       SELECT 1
       FROM discovery_market_supply_locations
       WHERE account_id = $1
         AND is_archived = false
         AND (ship_from_code = 'LISTING-STOCK' OR name = 'Listing stock')
     ) AS exists
