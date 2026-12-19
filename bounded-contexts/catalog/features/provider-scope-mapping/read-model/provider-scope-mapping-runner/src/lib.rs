//! The leased Catalog provider scope mapping replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored mapping fact
//! becomes the write of the incumbent
//! `buildProviderScopeMappingProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-provider-scope-mapping-projection";
pub const PROJECTION: &str = "catalog-provider-scope-mapping-projection";
pub const CHECKPOINT: &str = "catalog-provider-scope-mapping-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-provider-scope-mapping-projection";
pub const ACCEPTED: &str = "catalog.provider-scope-mapping.accepted";
pub const PROPOSED: &str = "catalog.provider-scope-mapping.proposed";
pub const REJECTED: &str = "catalog.provider-scope-mapping.rejected";
pub const REVOKED: &str = "catalog.provider-scope-mapping.revoked";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [ACCEPTED, PROPOSED, REJECTED, REVOKED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// `CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX`, which the review handlers'
/// `extractIdFromStreamId` strips.
pub const MAPPING_STREAM_PREFIX: &str = "catalog.provider-scope-mapping-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["catalog_provider_scope_mappings"];
pub const TRUNCATE: &str = "TRUNCATE TABLE catalog_provider_scope_mappings";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "catalog",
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
    rejected: "provider scope mapping mutation rejected",
    interrupted: "provider scope mapping transaction interrupted",
};

/// `upsertProviderScopeMapping`.
pub const PROPOSED_SQL: &str = r#"INSERT INTO catalog_provider_scope_mappings (
       mapping_id,
       scope_record_id,
       provider_key,
       unit_key,
       product_line_id,
       series_id,
       set_id,
       set_name,
       language_coordinates,
       confidence,
       review_status,
       provenance,
       evidence,
       disposition,
       disposition_reason,
       last_actor,
       last_reason,
       policy_version,
       proposed_at,
       reviewed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, NULL, $17, $18, $19, $18)
     ON CONFLICT (mapping_id) DO UPDATE SET
       scope_record_id = EXCLUDED.scope_record_id,
       provider_key = EXCLUDED.provider_key,
       unit_key = EXCLUDED.unit_key,
       product_line_id = EXCLUDED.product_line_id,
       series_id = EXCLUDED.series_id,
       set_id = EXCLUDED.set_id,
       set_name = EXCLUDED.set_name,
       language_coordinates = EXCLUDED.language_coordinates,
       confidence = EXCLUDED.confidence,
       review_status = EXCLUDED.review_status,
       provenance = EXCLUDED.provenance,
       evidence = EXCLUDED.evidence,
       disposition = EXCLUDED.disposition,
       disposition_reason = EXCLUDED.disposition_reason,
       last_actor = EXCLUDED.last_actor,
       last_reason = EXCLUDED.last_reason,
       policy_version = EXCLUDED.policy_version,
       reviewed_at = EXCLUDED.reviewed_at,
       updated_at = EXCLUDED.updated_at"#;
/// `applyProviderScopeMappingReview`, for acceptance, rejection and revocation.
pub const REVIEW_SQL: &str = r#"UPDATE catalog_provider_scope_mappings
     SET review_status = $2,
         last_actor = $3,
         last_reason = $4,
         policy_version = $5,
         reviewed_at = $6,
         updated_at = $6
     WHERE mapping_id = $1"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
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
    /// The incumbent's handler throws (reading a member of missing or null
    /// `coordinates`, or `extractIdFromStreamId` on a stream outside the
    /// mapping prefix), which quarantines the stream. The throw comes whatever
    /// the handler bound before it, so it outranks the stalls below.
    Poison(&'static str),
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// `JSON.stringify(value)` bound to a jsonb placeholder: undefined binds NULL
/// (the call returns undefined), anything else its JSON text, whose member
/// order and number spelling the jsonb cast does not keep.
pub fn json_bind(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream, &row.recorded_at).map(Some)
}

/// The write for a payload object; `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    recorded_at: &str,
) -> Result<Statement, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Some(recorded_at.to_owned());
    if kind != PROPOSED {
        // extractIdFromStreamId throws on another prefix, before any bind.
        let mapping_id = stream
            .strip_prefix(MAPPING_STREAM_PREFIX)
            .ok_or(Stop::Poison("streamId"))?;
        return Ok(Statement {
            sql: REVIEW_SQL,
            values: vec![
                Some(mapping_id.to_owned()),
                member("reviewStatus")?,
                member("actor")?,
                member("reason")?,
                member("policyVersion")?,
                recorded(),
            ],
        });
    }
    // `data.coordinates.productLineId` throws on missing or null coordinates.
    // Any other non-object reads every member as undefined.
    let coordinates = match data.get("coordinates") {
        None | Some(Value::Null) => return Err(Stop::Poison("coordinates")),
        Some(Value::Object(coordinates)) => Some(coordinates),
        Some(_) => None,
    };
    let coordinate = |name: &'static str| bind(coordinates.and_then(|c| c.get(name)), name);
    // Only the exact string is auto-accepted.
    let reviewed_at = match data.get("reviewStatus") {
        Some(Value::String(status)) if status == "auto-accepted" => recorded(),
        _ => None,
    };
    Ok(Statement {
        sql: PROPOSED_SQL,
        values: vec![
            member("mappingId")?,
            member("scopeRecordId")?,
            member("providerKey")?,
            member("unitKey")?,
            coordinate("productLineId")?,
            coordinate("seriesId")?,
            coordinate("setId")?,
            coordinate("setName")?,
            json_bind(coordinates.and_then(|c| c.get("language"))),
            member("confidence")?,
            member("reviewStatus")?,
            json_bind(data.get("provenance")),
            json_bind(data.get("evidence")),
            // `data.disposition ?? null` and `data.dispositionReason ?? null`:
            // undefined and null bind NULL, anything else as node-postgres
            // prepares it.
            member("disposition")?,
            member("dispositionReason")?,
            member("actor")?,
            member("policyVersion")?,
            recorded(),
            reviewed_at,
        ],
    })
}
