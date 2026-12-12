SELECT COUNT(*)::integer AS total_rows,
       COUNT(*) FILTER (WHERE eligibility_status = 'eligible')::integer AS eligible_rows,
       COUNT(*) FILTER (WHERE eligibility_status <> 'eligible')::integer AS excluded_rows,
       COUNT(*) FILTER (WHERE sync_status = 'failed')::integer AS failed_rows,
       COUNT(*) FILTER (WHERE diagnostic_status = 'disapproved')::integer AS disapproved_rows,
       COUNT(*) FILTER (
         WHERE eligibility_status <> 'eligible' OR sync_status = 'failed' OR diagnostic_status = 'disapproved'
       )::integer AS attention_rows,
       COUNT(*) FILTER (
         WHERE last_submitted_payload_hash IS NOT NULL
           AND delete_submitted_at IS NULL
           AND (tombstone_status <> 'live' OR eligibility_status <> 'eligible')
       )::integer AS pending_delete_rows,
       COUNT(*) FILTER (
         WHERE eligibility_status = 'eligible'
           AND tombstone_status = 'live'
           AND last_submitted_payload_hash IS NOT NULL
           AND payload_hash IS DISTINCT FROM last_submitted_payload_hash
       )::integer AS stale_rows,
       COUNT(*) FILTER (
         WHERE eligibility_status = 'eligible'
           AND tombstone_status = 'live'
           AND last_submitted_payload_hash IS NOT NULL
           AND COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz
       )::integer AS nearing_refresh_rows,
       COUNT(*) FILTER (
         WHERE last_submitted_payload_hash IS NOT NULL
           AND delete_submitted_at IS NULL
           AND COALESCE(diagnostic_status, 'unknown') IN ('pending', 'unknown')
       )::integer AS pending_diagnostics_rows
FROM discovery_google_shopping_feed_rows
