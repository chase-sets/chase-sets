SELECT jsonb_build_object(
         'jobId', parent.job_id, 'jobKind', parent.job_kind, 'status', parent.status,
         'payload', parent.payload, 'result', decoded.result, 'errorMessage', parent.error_message,
         'eventContext', jsonb_build_object(
           'tenantId', decoded.owner->'tenantId',
           'audit', jsonb_build_object(
             'forAccountId', decoded.owner->'audit'->'forAccountId',
             'performedByUserId', decoded.owner->'audit'->'performedByUserId')),
         'createdAt', to_char(parent.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'updatedAt', to_char(parent.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
       ) AS parent,
       COALESCE(children.snapshots, '{}'::jsonb) AS children
FROM catalog_source_observation_integration_durable_jobs AS parent
CROSS JOIN LATERAL (
  SELECT CASE
           WHEN jsonb_typeof(parent.event_context) = 'string'
             AND (parent.event_context #>> '{}') IS JSON OBJECT
           THEN (parent.event_context #>> '{}')::jsonb
           ELSE parent.event_context
         END AS owner,
         CASE
           WHEN jsonb_typeof(parent.result) = 'string'
             AND (parent.result #>> '{}') IS JSON OBJECT
           THEN (parent.result #>> '{}')::jsonb
           ELSE parent.result
         END AS result
) AS decoded
LEFT JOIN LATERAL (
  SELECT jsonb_object_agg(
    child.job_id,
    jsonb_build_object(
      'lease_expired', COALESCE(
        date_trunc('milliseconds', child.claimed_until) <= date_trunc('milliseconds', statement_timestamp()), true),
      'record', jsonb_build_object(
        'jobId', child.job_id, 'status', child.status, 'payload', child.payload,
        'progress', child.progress, 'result', child.result, 'errorMessage', child.error_message,
        'eventContext', jsonb_build_object(
          'tenantId', identity.owner->'tenantId',
          'audit', jsonb_build_object(
            'forAccountId', identity.owner->'audit'->'forAccountId',
            'performedByUserId', identity.owner->'audit'->'performedByUserId')),
        'createdAt', to_char(child.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'startedAt', to_char(child.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'completedAt', to_char(child.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', to_char(child.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    )
  ) AS snapshots
  FROM (
    SELECT DISTINCT link.value->>'childJobId' AS id
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(decoded.result->'childJobs') = 'array'
           THEN decoded.result->'childJobs' ELSE '[]'::jsonb END
    ) AS link(value)
    WHERE jsonb_typeof(link.value->'childJobId') = 'string'
  ) AS linked
  JOIN catalog_source_observation_integration_durable_jobs AS child ON child.job_id = linked.id
  CROSS JOIN LATERAL (
    SELECT CASE
             WHEN jsonb_typeof(child.event_context) = 'string'
               AND (child.event_context #>> '{}') IS JSON OBJECT
             THEN (child.event_context #>> '{}')::jsonb
             ELSE child.event_context
           END AS owner
  ) AS identity
  WHERE identity.owner->'tenantId' = to_jsonb($2::text)
    AND identity.owner->'audit'->'forAccountId' = to_jsonb($3::text)
    AND identity.owner->'audit'->'performedByUserId' = to_jsonb($4::text)
) AS children ON true
WHERE parent.job_id = $1
  AND parent.job_kind = 'catalog-sync-scope'
  AND decoded.owner->'tenantId' = to_jsonb($2::text)
  AND decoded.owner->'audit'->'forAccountId' = to_jsonb($3::text)
  AND decoded.owner->'audit'->'performedByUserId' = to_jsonb($4::text)
