
SELECT parent.job_id,
       parent.status AS fanout,
       CASE WHEN jsonb_typeof(parent.payload->'selectedUnits') = 'array'
            THEN jsonb_array_length(parent.payload->'selectedUnits') END AS selected,
       CASE WHEN COALESCE(jsonb_typeof(parent.result->'childJobs'), 'null') IN ('array', 'null')
            THEN COALESCE(children.links, '[]'::jsonb) END AS links
FROM catalog_source_observation_integration_durable_jobs AS parent
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object(
    'link', link.value->>'syncRunLinkState',
    'job', CASE WHEN child.job_id IS NOT NULL THEN jsonb_build_object(
      'status', child.status,
      'phase', child.progress->>'phase',
      'extension_scope', COALESCE(child.payload->'scope'->>'execution' IN
        ('extension-set-names', 'extension-sealed-products'), false),
      'lease_expired', COALESCE(
        date_trunc('milliseconds', child.claimed_until) <= date_trunc('milliseconds', statement_timestamp()), true),
      'failed_outcomes', CASE WHEN jsonb_typeof(child.result->'failed') = 'number'
        THEN (child.result->>'failed')::numeric > 0 ELSE false END,
      'operator_cancelled', COALESCE(child.error_message = $5, false)
    ) END
  ) ORDER BY link.ordinality) AS links
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(parent.result->'childJobs') = 'array'
         THEN parent.result->'childJobs' ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS link(value, ordinality)
  LEFT JOIN catalog_source_observation_integration_durable_jobs AS child
    ON child.job_id = link.value->>'childJobId'
   AND link.value->>'syncRunLinkState' IN ('attached-to-child-payload', 'reused-active-child-job')
   AND child.job_kind IN ('import', 'extension-set-names', 'extension-sealed-products')
   AND child.event_context->'tenantId' = to_jsonb($2::text)
   AND child.event_context->'audit'->'forAccountId' = to_jsonb($3::text)
   AND child.event_context->'audit'->'performedByUserId' = to_jsonb($4::text)
) AS children ON true
WHERE parent.job_id = $1
  AND parent.job_kind = 'catalog-sync-scope'
  AND parent.event_context->'tenantId' = to_jsonb($2::text)
  AND parent.event_context->'audit'->'forAccountId' = to_jsonb($3::text)
  AND parent.event_context->'audit'->'performedByUserId' = to_jsonb($4::text)
