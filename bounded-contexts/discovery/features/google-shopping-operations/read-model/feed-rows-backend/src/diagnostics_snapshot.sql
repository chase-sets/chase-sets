SELECT row_id,
       listing_id,
       account_id,
       catalog_catalog_item_id,
       product_id,
       merchant_offer_id,
       external_seller_id,
       diagnostic_status,
       diagnostic_destination_statuses,
       diagnostic_issues,
       last_diagnostic_at
FROM discovery_google_shopping_feed_rows
WHERE last_submitted_payload_hash IS NOT NULL
  AND delete_submitted_at IS NULL
ORDER BY COALESCE(last_diagnostic_at, 'epoch'::timestamptz) DESC, row_id ASC
LIMIT $1
