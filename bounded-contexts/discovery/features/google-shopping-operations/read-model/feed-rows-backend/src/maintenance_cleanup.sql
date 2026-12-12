SELECT 'cleanup' AS action,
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
WHERE last_submitted_payload_hash IS NOT NULL
  AND delete_submitted_at IS NULL
  AND (tombstone_status <> 'live' OR eligibility_status <> 'eligible')
ORDER BY updated_at ASC, row_id ASC
LIMIT $1
