export const pickRepairDue =
  "(pick_summary->>'repairFailedAt')::timestamptz <= statement_timestamp() - interval '15 minutes'";

// Build only the seller-safe facts needed for the pick queue, once at creation or backfill.
// The private shipping addresses and large package-plan snapshots never enter this projection.
export function projectPickSummary(mode: "created" | "backfill" | "repair") {
  const writable =
    mode === "backfill"
      ? "authority.pick_summary IS NULL"
      : mode === "created"
        ? "(authority.pick_summary IS NULL OR authority.pick_summary ? 'repairFailedAt')"
        : `(authority.pick_summary IS NULL OR ${pickRepairDue})`;
  const predicate =
    mode === "created"
      ? "AND authority.channel_fulfillment_record_id=$1"
      : mode === "repair"
        ? "AND authority.seller_account_id=$1 AND authority.channel_fulfillment_record_id=ANY($2::text[]) LIMIT 50"
        : "";
  return `WITH headers AS (
    SELECT authority.channel_fulfillment_record_id AS id, e.payload, e.stream_id, e.tenant_id, e.for_account_id
    FROM fulfillment_channel_fulfillment_record_tenant_resolutions authority
    JOIN event_store_events e ON e.stream_id='fulfillment.channel-fulfillment-record-' || authority.channel_fulfillment_record_id
      AND e.event_type='fulfillment.channel-fulfillment-record.created'
      AND e.tenant_id=authority.tenant_id AND e.for_account_id=authority.seller_account_id
    WHERE authority.status='resolved' AND ${writable}
      ${predicate}
  ), snapshots AS MATERIALIZED (
    SELECT id,for_account_id,CASE WHEN payload ? 'partCount' THEN (
      SELECT CASE WHEN count(*)=(headers.payload->>'partCount')::int
        AND encode(sha256(string_agg(decode(part.payload->>'bytes','base64'),''::bytea ORDER BY part.stream_version)),'hex')
          =headers.payload->>'snapshotSha256'
        THEN convert_from(string_agg(decode(part.payload->>'bytes','base64'),''::bytea ORDER BY part.stream_version),'UTF8')::jsonb END
      FROM event_store_events part WHERE part.stream_id=headers.stream_id AND part.tenant_id=headers.tenant_id
        AND part.for_account_id=headers.for_account_id AND part.event_type='fulfillment.channel-fulfillment-record.snapshot-part'
    ) ELSE payload END AS snapshot FROM headers
  )
  UPDATE fulfillment_channel_fulfillment_record_tenant_resolutions authority SET pick_summary=jsonb_build_object(
    'recordId',id,'providerKey',snapshot->'providerKey','connectionId',snapshot->'connectionId',
    'externalOrderReference',snapshot->'externalOrderReference','orderedAt',snapshot->'orderedAt',
    'packageId',CASE WHEN snapshot->'exceptions'='[]'::jsonb AND snapshot->'packagePlan'->>'packageCount'='1'
      AND jsonb_array_length(snapshot->'packagePlan'->'packages')=1
      THEN snapshot->'packagePlan'->'packages'->0->>'packageId' END,
    'lines',(SELECT jsonb_agg(jsonb_build_object(
      'saleKey',line->'saleKey','inventoryItemId',line->'inventoryItemId','storageLocationId',line->'storageLocationId',
      'catalogItemId',line->'catalogItemId','productId',line->'productId','quantity',line->'quantity'))
      FROM jsonb_array_elements(snapshot->'lines') line))
  FROM snapshots WHERE authority.channel_fulfillment_record_id=id AND snapshot->>'channelFulfillmentRecordId'=id
    AND authority.status='resolved' AND ${writable}
    AND snapshot->>'sellerAccountId'=for_account_id AND snapshot->>'status'='active'`;
}
