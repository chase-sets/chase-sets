//! The leased Fulfillment channel record replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored fact becomes the statements of the incumbent
//! `buildChannelRecordProjectionHandlers` and
//! `buildChannelPackageProjectionHandlers` with node-postgres's binds over the
//! passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.fulfillment-channel-record-projection";
pub const PROJECTION: &str = "fulfillment-channel-record-projection";
pub const CHECKPOINT: &str = "fulfillment-channel-record-projection:fulfillment:v1";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-channel-record-projection";
pub const CREATED: &str = "fulfillment.channel-fulfillment-record.created";
pub const QUARANTINED: &str = "fulfillment.channel-fulfillment-record.quarantined";
pub const DISPATCHED: &str = "fulfillment.channel-package.dispatched";
pub const PACKED: &str = "fulfillment.channel-package.packed";
pub const RECORDED: &str = "fulfillment.channel-package.write-back-recorded";
pub const RETRIED: &str = "fulfillment.channel-package.write-back-retry-queued";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 6] = [CREATED, QUARANTINED, DISPATCHED, PACKED, RECORDED, RETRIED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["fulfillment."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "fulfillment_channel_fulfillment_record_tenant_resolutions",
    "fulfillment_channel_package_pages",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "fulfillment",
    target: "fulfillment",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "fulfillment channel record mutation rejected",
    interrupted: "fulfillment channel record transaction interrupted",
};

// The incumbent's statements, byte for byte once its templates are filled.
/// `upsertPostageSubjectAuthority` for a channel record: the record's tenant and
/// seller, quarantined when a later fact names another.
pub const AUTHORITY_SQL: &str = r#"INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions (
       channel_fulfillment_record_id, tenant_id, seller_account_id, status, reason_code, resolved_at
     ) VALUES ($1, $2, $3, 'resolved', 'authoritative-history', $4)
     ON CONFLICT (channel_fulfillment_record_id) DO UPDATE
     SET status = CASE
           WHEN fulfillment_channel_fulfillment_record_tenant_resolutions.status = 'resolved'
                AND fulfillment_channel_fulfillment_record_tenant_resolutions.tenant_id = EXCLUDED.tenant_id
                AND fulfillment_channel_fulfillment_record_tenant_resolutions.seller_account_id = EXCLUDED.seller_account_id
           THEN 'resolved' ELSE 'quarantined' END,
         reason_code = CASE
           WHEN fulfillment_channel_fulfillment_record_tenant_resolutions.status = 'resolved'
                AND fulfillment_channel_fulfillment_record_tenant_resolutions.tenant_id = EXCLUDED.tenant_id
                AND fulfillment_channel_fulfillment_record_tenant_resolutions.seller_account_id = EXCLUDED.seller_account_id
           THEN 'authoritative-history' ELSE 'projection-identity-mismatch' END,
         resolved_at = CASE
           WHEN fulfillment_channel_fulfillment_record_tenant_resolutions.status = 'resolved'
                AND fulfillment_channel_fulfillment_record_tenant_resolutions.tenant_id = EXCLUDED.tenant_id
                AND fulfillment_channel_fulfillment_record_tenant_resolutions.seller_account_id = EXCLUDED.seller_account_id
           THEN EXCLUDED.resolved_at ELSE fulfillment_channel_fulfillment_record_tenant_resolutions.resolved_at END"#;
/// `projectPickSummary("created")`: the seller-safe facts of the pick queue,
/// read from the record's own stored events in the target database.
pub const PICK_SUMMARY_SQL: &str = r#"WITH headers AS (
    SELECT authority.channel_fulfillment_record_id AS id, e.payload, e.stream_id, e.tenant_id, e.for_account_id
    FROM fulfillment_channel_fulfillment_record_tenant_resolutions authority
    JOIN event_store_events e ON e.stream_id='fulfillment.channel-fulfillment-record-' || authority.channel_fulfillment_record_id
      AND e.event_type='fulfillment.channel-fulfillment-record.created'
      AND e.tenant_id=authority.tenant_id AND e.for_account_id=authority.seller_account_id
    WHERE authority.status='resolved' AND (authority.pick_summary IS NULL OR authority.pick_summary ? 'repairFailedAt')
      AND authority.channel_fulfillment_record_id=$1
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
    AND authority.status='resolved' AND (authority.pick_summary IS NULL OR authority.pick_summary ? 'repairFailedAt')
    AND snapshot->>'sellerAccountId'=for_account_id AND snapshot->>'status'='active'"#;
/// A record its observation could no longer prove.
pub const QUARANTINED_SQL: &str = r#"INSERT INTO fulfillment_channel_fulfillment_record_tenant_resolutions
          (channel_fulfillment_record_id,status,reason_code,resolved_at)
         VALUES ($1,'quarantined','projection-identity-mismatch',$2)
         ON CONFLICT (channel_fulfillment_record_id) DO UPDATE
         SET status='quarantined',reason_code='projection-identity-mismatch'
         WHERE fulfillment_channel_fulfillment_record_tenant_resolutions.status='resolved'"#;
/// A package packed whole or by line.
pub const PACKED_SQL: &str = r#"INSERT INTO fulfillment_channel_package_pages
          (package_id,batch_id,purchase_record_id,tenant_id,seller_account_id,package_version,packing,members,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
         ON CONFLICT (package_id) DO UPDATE SET package_version=EXCLUDED.package_version,
           packing=EXCLUDED.packing,members=EXCLUDED.members,updated_at=EXCLUDED.updated_at
         WHERE fulfillment_channel_package_pages.package_version < EXCLUDED.package_version"#;
/// A dispatch, which starts each member's write-back history.
pub const DISPATCHED_SQL: &str = r#"UPDATE fulfillment_channel_package_pages
         SET package_version=$2,label_reference=$3,dispatched_at=$4,tracking_identifier=$5,public_tracking_url=$6,updated_at=$4,
             members=(SELECT COALESCE(jsonb_agg(
               CASE WHEN dispatch.value IS NULL THEN stored.value
               ELSE jsonb_set(stored.value,'{writeBacks}',
                 COALESCE(stored.value->'writeBacks','[]'::jsonb) || jsonb_build_array(jsonb_build_object(
                   'kind',dispatch.value->>'kind','labelReference',$3::text,
                   'attemptKey',dispatch.value->>'attemptKey',
                   'state',COALESCE(dispatch.value->>'state','pending'),'at',$8::text
                 ) || CASE WHEN dispatch.value ? 'reason'
                   THEN jsonb_build_object('reason',dispatch.value->>'reason') ELSE '{}'::jsonb END))
               END ORDER BY stored.position),'[]'::jsonb)
               FROM jsonb_array_elements(members) WITH ORDINALITY AS stored(value, position)
               LEFT JOIN LATERAL (
                 SELECT candidate AS value FROM jsonb_array_elements($7::jsonb) candidate
                  WHERE candidate->>'recordId'=stored.value->>'recordId' LIMIT 1
               ) dispatch ON true)
         WHERE package_id=$1 AND package_version=$2-1"#;
/// A rejected write-back queued again.
pub const RETRIED_SQL: &str = r#"UPDATE fulfillment_channel_package_pages
         SET package_version=$2,updated_at=$3,
             members=(SELECT COALESCE(jsonb_agg(
               CASE WHEN member->>'recordId'=$4 THEN
                 jsonb_set(member,'{writeBacks}',COALESCE(member->'writeBacks','[]'::jsonb) || jsonb_build_array(jsonb_build_object(
                   'kind',$5::text,'labelReference',$6::text,'attemptKey',$7::text,'state','pending','at',$8::text
                 )))
               ELSE member END
             ),'[]'::jsonb) FROM jsonb_array_elements(members) member)
         WHERE package_id=$1 AND package_version=$2-1"#;
/// A write-back's outcome.
pub const RECORDED_SQL: &str = r#"UPDATE fulfillment_channel_package_pages
         SET package_version=$2,updated_at=$3,
             members=(SELECT COALESCE(jsonb_agg(
               CASE WHEN member->>'recordId'=$4 THEN
                 jsonb_set(member,'{writeBacks}',COALESCE((SELECT jsonb_agg(
                   CASE WHEN write_back->>'attemptKey'=$5
                     THEN write_back || jsonb_build_object('state',$6::text,'at',$7::text)
                       || CASE WHEN $8::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('reason',$8::text) END
                       || CASE WHEN $9::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('operationId',$9::text) END
                     ELSE write_back END
                 ) FROM jsonb_array_elements(COALESCE(member->'writeBacks','[]'::jsonb)) write_back),'[]'::jsonb))
               ELSE member END
             ),'[]'::jsonb) FROM jsonb_array_elements(members) member)
         WHERE package_id=$1 AND package_version=$2-1"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent handler throws over the packed members, which quarantines
    /// the stream.
    Poison,
    /// An array or object where the incumbent binds a scalar or names a line.
    /// This port does not build JavaScript's text for one; the group stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(data: &Map<String, Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(name) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// Whether the incumbent's handler reads `event.tenantId`.
pub fn reads_tenant(kind: &str) -> bool {
    matches!(kind, CREATED | PACKED)
}

/// The incumbent's statements for a handled fact, in order, or `None` for
/// another type. `tenant` is the stored event's, read only for a kind that
/// `reads_tenant`. The version guards are in the SQL.
pub fn plan(row: &Fact, tenant: &str) -> Result<Option<Vec<Statement>>, Stop> {
    planned(&row.kind, &row.payload, tenant)
}

/// `plan` for an event another group of this context is appending.
pub fn planned(
    kind: &str,
    payload: &Value,
    tenant: &str,
) -> Result<Option<Vec<Statement>>, Stop> {
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = payload.as_object().ok_or(Stop::Data)?;
    let get = |name| bind(data, name);
    let tenant = || Some(tenant.to_owned());
    let one = |sql, values| vec![Statement { sql, values }];
    Ok(Some(match kind {
        CREATED => {
            let id = get("channelFulfillmentRecordId")?;
            vec![
                Statement {
                    sql: AUTHORITY_SQL,
                    values: vec![
                        id.clone(),
                        tenant(),
                        get("sellerAccountId")?,
                        get("createdAt")?,
                    ],
                },
                Statement {
                    sql: PICK_SUMMARY_SQL,
                    values: vec![id],
                },
            ]
        }
        QUARANTINED => one(
            QUARANTINED_SQL,
            vec![get("channelFulfillmentRecordId")?, get("quarantinedAt")?],
        ),
        PACKED => one(
            PACKED_SQL,
            vec![
                get("packageId")?,
                get("batchId")?,
                get("purchaseRecordId")?,
                tenant(),
                get("sellerAccountId")?,
                get("packageVersion")?,
                Some(
                    if data.get("mode").and_then(Value::as_str) == Some("all") {
                        "packed"
                    } else {
                        "packing"
                    }
                    .to_owned(),
                ),
                Some(packed_members(data)?),
                get("occurredAt")?,
            ],
        ),
        DISPATCHED => one(
            DISPATCHED_SQL,
            vec![
                get("packageId")?,
                get("packageVersion")?,
                get("labelReference")?,
                get("occurredAt")?,
                get("trackingIdentifier")?,
                get("publicTrackingUrl")?,
                // `JSON.stringify(undefined)` is undefined, bound as NULL.
                data.get("members").map(js::stringify),
                get("occurredAt")?,
            ],
        ),
        RETRIED => one(
            RETRIED_SQL,
            vec![
                get("packageId")?,
                get("packageVersion")?,
                get("occurredAt")?,
                get("recordId")?,
                get("kind")?,
                get("labelReference")?,
                get("attemptKey")?,
                get("occurredAt")?,
            ],
        ),
        _ => one(
            RECORDED_SQL,
            vec![
                get("packageId")?,
                get("packageVersion")?,
                get("occurredAt")?,
                get("recordId")?,
                get("attemptKey")?,
                get("state")?,
                get("occurredAt")?,
                get("reason")?,
                get("operationId")?,
            ],
        ),
    }))
}

/// The packed handler's `JSON.stringify(members)`. It throws where a member
/// has no `lines` array to map, or a member or line is null.
fn packed_members(data: &Map<String, Value>) -> Result<String, Stop> {
    let members = data
        .get("members")
        .and_then(Value::as_array)
        .ok_or(Stop::Poison)?;
    let mapped: Vec<Value> = members
        .iter()
        .map(|member| {
            // Only an object can carry `lines`, so any other member throws.
            let member = member.as_object().ok_or(Stop::Poison)?;
            let lines = member
                .get("lines")
                .and_then(Value::as_array)
                .ok_or(Stop::Poison)?;
            let mut quantities = Map::new();
            for line in lines {
                let (key, quantity) = packed_line(line)?;
                // `Object.fromEntries` keeps the last entry of a key, and
                // `JSON.stringify` drops an undefined one.
                match quantity {
                    Some(quantity) => quantities.insert(key, quantity),
                    None => quantities.remove(&key),
                };
            }
            let mut page = Map::new();
            for name in ["recordId", "externalOrderReference"] {
                if let Some(value) = member.get(name) {
                    page.insert(name.to_owned(), value.clone());
                }
            }
            page.insert("packedQuantityByLine".to_owned(), quantities.into());
            page.insert("writeBacks".to_owned(), Value::Array(vec![]));
            Ok(page.into())
        })
        .collect::<Result<_, _>>()?;
    Ok(js::stringify(&Value::Array(mapped)))
}

/// `[line.lineId, line.packedQuantity]` with the id as a property key.
fn packed_line(line: &Value) -> Result<(String, Option<Value>), Stop> {
    if line.is_null() {
        return Err(Stop::Poison);
    }
    let member = |name: &str| line.as_object().and_then(|line| line.get(name));
    let key = match member("lineId") {
        None => "undefined".to_owned(),
        Some(Value::String(id)) => id.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion("lineId")),
        Some(scalar) => js::stringify(scalar),
    };
    Ok((key, member("packedQuantity").cloned()))
}
