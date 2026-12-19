//! The leased Authenticity case replay pass, its truncating reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored case fact becomes the write of the
//! incumbent `buildAuthenticityCaseProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "authenticity.authenticity-case-projection";
pub const PROJECTION: &str = "authenticity-case-projection";
pub const CHECKPOINT: &str = "authenticity-case-projection:authenticity:v1";
pub const LEASE: &str = "projection-group:authenticity.authenticity-case-projection";
pub const FORWARDED: &str = "authenticity.case.forwarded";
pub const INBOUND_TRACKING: &str = "authenticity.case.inbound-tracking-recorded";
pub const INSPECTION_STARTED: &str = "authenticity.case.inspection-started";
pub const OPENED: &str = "authenticity.case.opened";
pub const RECEIVED: &str = "authenticity.case.received";
pub const RETURNED: &str = "authenticity.case.returned";
pub const VERDICT: &str = "authenticity.case.verdict-recorded";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 7] = [
    FORWARDED,
    INBOUND_TRACKING,
    INSPECTION_STARTED,
    OPENED,
    RECEIVED,
    RETURNED,
    VERDICT,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["authenticity."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["authenticity_cases"];
pub const TRUNCATE: &str = "TRUNCATE TABLE authenticity_cases";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "authenticity",
    target: "authenticity",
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
    rejected: "authenticity case mutation rejected",
    interrupted: "authenticity case transaction interrupted",
};

pub const OPENED_SQL: &str = r#"INSERT INTO authenticity_cases (
           case_id,
           order_id,
           seller_account_id,
           buyer_account_id,
           order_snapshot,
           authenticity_plan,
           status,
           opened_at,
           created_at,
           updated_at,
           last_stream_version
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'awaiting-inbound', $7, $8, $8, $9)
         ON CONFLICT (case_id) DO UPDATE
         SET order_id = $2,
             seller_account_id = $3,
             buyer_account_id = $4,
             order_snapshot = $5,
             authenticity_plan = $6,
             status = 'awaiting-inbound',
             opened_at = $7,
             updated_at = $8,
             last_stream_version = $9
         WHERE authenticity_cases.last_stream_version < $9"#;
pub const INBOUND_TRACKING_SQL: &str = r#"UPDATE authenticity_cases
         SET inbound_tracking_identifier = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE case_id = $1
           AND last_stream_version < $4"#;
pub const RECEIVED_SQL: &str = r#"UPDATE authenticity_cases
         SET status = 'received',
             received_at = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE case_id = $1
           AND last_stream_version < $4"#;
pub const INSPECTION_STARTED_SQL: &str = r#"UPDATE authenticity_cases
         SET status = 'inspecting',
             inspector_account_id = $2,
             inspection_started_at = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE case_id = $1
           AND last_stream_version < $5"#;
pub const VERDICT_SQL: &str = r#"UPDATE authenticity_cases
         SET status = $2,
             verdict = $2,
             verdict_reason_codes = $3,
             checklist_results = $4,
             evidence_photo_refs = $5,
             line_notes = $6,
             inspector_account_id = $7,
             verdict_recorded_at = $8,
             updated_at = $9,
             last_stream_version = $10
         WHERE case_id = $1
           AND last_stream_version < $10"#;
pub const FORWARDED_SQL: &str = r#"UPDATE authenticity_cases
         SET status = 'forwarded',
             forwarded_at = $2,
             outbound_tracking_identifier = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE case_id = $1
           AND last_stream_version < $5"#;
pub const RETURNED_SQL: &str = r#"UPDATE authenticity_cases
         SET status = 'returned',
             returned_at = $2,
             return_reason = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE case_id = $1
           AND last_stream_version < $5"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent's handlers read payload
/// members without dereferencing them, so none throws; PostgreSQL's
/// rejections quarantine on both sides as the shared runner applies them.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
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
    plan_data(&row.kind, data, row.version, &row.recorded_at)
}

/// The write for a payload object, or `None` for another type; `version` is `event.streamVersion` and
/// `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    version: i64,
    recorded_at: &str,
) -> Result<Option<Statement>, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let json = |name: &'static str| json_bind(data.get(name));
    let recorded = Some(recorded_at.to_owned());
    let version = Some(version.to_string());
    let (sql, values) = match kind {
        OPENED => (
            OPENED_SQL,
            vec![
                member("caseId")?,
                member("orderId")?,
                member("sellerAccountId")?,
                member("buyerAccountId")?,
                json("orderSnapshot"),
                json("authenticityPlan"),
                member("openedAt")?,
                recorded,
                version,
            ],
        ),
        INBOUND_TRACKING => (
            INBOUND_TRACKING_SQL,
            vec![
                member("caseId")?,
                member("inboundTrackingIdentifier")?,
                recorded,
                version,
            ],
        ),
        RECEIVED => (
            RECEIVED_SQL,
            vec![member("caseId")?, member("receivedAt")?, recorded, version],
        ),
        INSPECTION_STARTED => (
            INSPECTION_STARTED_SQL,
            vec![
                member("caseId")?,
                member("inspectorAccountId")?,
                member("startedAt")?,
                recorded,
                version,
            ],
        ),
        VERDICT => (
            VERDICT_SQL,
            vec![
                member("caseId")?,
                member("verdict")?,
                json("reasonCodes"),
                json("checklistResults"),
                json("evidencePhotoRefs"),
                json("lineNotes"),
                member("inspectorAccountId")?,
                member("decidedAt")?,
                recorded,
                version,
            ],
        ),
        FORWARDED => (
            FORWARDED_SQL,
            vec![
                member("caseId")?,
                member("forwardedAt")?,
                member("outboundTrackingIdentifier")?,
                recorded,
                version,
            ],
        ),
        RETURNED => (
            RETURNED_SQL,
            vec![
                member("caseId")?,
                member("returnedAt")?,
                member("returnReason")?,
                recorded,
                version,
            ],
        ),
        _ => return Ok(None),
    };
    Ok(Some(Statement { sql, values }))
}
