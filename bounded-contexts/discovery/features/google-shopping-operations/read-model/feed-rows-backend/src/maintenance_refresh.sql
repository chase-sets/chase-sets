SELECT 'refresh' AS action,
       row_id,
       listing_id,
       merchant_offer_id,
       eligibility_status,
       tombstone_status,
       sync_status,
       payload_hash,
       last_submitted_payload_hash,
       last_submitted_at,
       last_accepted_at,
       delete_submitted_at
FROM discovery_google_shopping_feed_rows
WHERE eligibility_status = 'eligible'
  AND tombstone_status = 'live'
  AND payload IS NOT NULL
  AND payload_hash IS NOT NULL
  AND last_submitted_payload_hash IS NOT NULL
  AND delete_submitted_at IS NULL
  AND COALESCE(last_accepted_at, last_submitted_at) IS NOT NULL
  AND COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz
ORDER BY COALESCE(last_accepted_at, last_submitted_at) ASC, row_id ASC
LIMIT $2
