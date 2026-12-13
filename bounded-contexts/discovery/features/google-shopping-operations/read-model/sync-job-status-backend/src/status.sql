SELECT job_id,
       job_kind,
       status,
       progress,
       result,
       error_message,
       created_at,
       started_at,
       completed_at,
       updated_at
FROM discovery_google_shopping_sync_jobs
WHERE job_id = $1
