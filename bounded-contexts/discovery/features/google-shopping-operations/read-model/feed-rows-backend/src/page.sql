WITH limited_page AS (
  SELECT row_id,
         listing_id,
         account_id,
         catalog_catalog_item_id,
         product_id,
         merchant_offer_id,
         external_seller_id,
         canonical_url,
         target_country,
         content_language,
         feed_label,
         payload_hash,
         eligibility_status,
         exclusion_reasons,
         image_eligibility_status,
         image_exclusion_reasons,
         shipping_policy_url,
         return_policy_url,
         return_policy_label,
         sync_status,
         last_submitted_payload_hash,
         last_submitted_at,
         last_accepted_at,
         last_sync_attempted_at,
         last_sync_error_code,
         last_sync_error_message,
         last_provider_operation,
         diagnostic_status,
         diagnostic_issues,
         last_diagnostic_at,
         tombstone_status,
         delete_submitted_at,
         updated_at
  FROM discovery_google_shopping_feed_rows
  {predicate}
  ORDER BY {order}
  LIMIT ${limit}
)
SELECT page.*, COALESCE(item.title, listing.item_title) AS title
FROM (
  SELECT limited_page.*, ROW_NUMBER() OVER (ORDER BY {order}) AS page_order
  FROM limited_page
) AS page
LEFT JOIN discovery_item_detail_pages AS item
  ON item.catalog_item_id = page.catalog_catalog_item_id
LEFT JOIN discovery_market_listings AS listing
  ON listing.listing_id = page.listing_id
ORDER BY page.page_order
