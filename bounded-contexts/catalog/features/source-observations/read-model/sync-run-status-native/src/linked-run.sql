
SELECT parent.job_id,
       parent.status AS fanout,
       parent.error_message AS run_error,
       CASE WHEN jsonb_typeof(parent.payload->'selectedUnits') = 'array'
            THEN jsonb_array_length(parent.payload->'selectedUnits') END AS selected,
       CASE WHEN COALESCE(jsonb_typeof(parent.result->'childJobs'), 'null') IN ('array', 'null')
            THEN COALESCE(children.links, '[]'::jsonb) END AS links
FROM catalog_source_observation_integration_durable_jobs AS parent
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object(
    'link', link.value->>'syncRunLinkState',
    'provider', CASE WHEN jsonb_typeof(link.value->'providerKey') = 'string'
                THEN link.value->>'providerKey' END,
    'unit', CASE WHEN jsonb_typeof(link.value->'unitKey') = 'string'
            THEN link.value->>'unitKey' END,
    'link_error', CASE WHEN jsonb_typeof(link.value->'errorMessage') = 'string'
                  THEN link.value->>'errorMessage' END,
    'job', CASE WHEN child.job_id IS NOT NULL THEN jsonb_build_object(
      'status', child.status,
      'phase', child.progress->>'phase',
      'asked_unit', CASE WHEN jsonb_typeof(child.payload->'scope'->'ingestionUnitKey') = 'string'
                    THEN child.payload->'scope'->>'ingestionUnitKey' END,
      'extension_scope', COALESCE(child.payload->'scope'->>'execution' IN
        ('extension-set-names', 'extension-sealed-products'), false),
      'lease_expired', COALESCE(
        date_trunc('milliseconds', child.claimed_until) <= date_trunc('milliseconds', statement_timestamp()), true),
      'failed_outcomes', CASE WHEN jsonb_typeof(child.result->'failed') = 'number'
        THEN (child.result->>'failed')::numeric > 0 ELSE false END,
      'operator_cancelled', COALESCE(child.error_message = $5, false),
      'job_error', child.error_message,
      'result_failed', CASE WHEN child.result->>'failed' ~ '^(0|[1-9][0-9]{0,15})$'
                        AND jsonb_typeof(child.result->'failed') = 'number'
        THEN (child.result->>'failed')::bigint END,
      'failed_reasons', (
        SELECT jsonb_agg(outcome.value->'reason' ORDER BY outcome.ordinality)
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(child.result->'outcomes') = 'array'
               THEN child.result->'outcomes' ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS outcome(value, ordinality)
        WHERE outcome.value->>'status' = 'failed' AND jsonb_typeof(outcome.value->'reason') = 'string'
      )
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
