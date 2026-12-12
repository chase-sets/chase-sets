SELECT
  CASE WHEN COUNT(DISTINCT price_currency_code) = 1
    THEN MIN(CASE WHEN price_amount ~ '^[[:space:]]*0*[0-9]{1,10}([.][0-9]{1,2})?[[:space:]]*$'
                  THEN price_amount::numeric END)::text ELSE NULL END AS lowest_price_amount,
  CASE WHEN COUNT(DISTINCT price_currency_code) = 1
    THEN MIN(price_currency_code) ELSE NULL END AS lowest_price_currency_code,
  COUNT(*)::integer AS active_listing_count,
  COALESCE(SUM(visible_quantity), 0)::integer AS total_visible_quantity
FROM public.discovery_item_page_reader_listings AS listing
WHERE catalog_catalog_item_id = $1
