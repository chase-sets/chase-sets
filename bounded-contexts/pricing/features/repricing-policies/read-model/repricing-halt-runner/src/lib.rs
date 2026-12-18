//! The leased Pricing repricing halt replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored halt fact becomes the upsert of the incumbent
//! `buildRepricingHaltProjectionHandlers`, with the values node-postgres
//! would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.pricing-repricing-halt-projection";
pub const PROJECTION: &str = "pricing-repricing-halt-projection";
pub const CHECKPOINT: &str = "pricing-repricing-halt-projection:pricing:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-repricing-halt-projection";
pub const ENGAGED: &str = "pricing.repricing-halt.engaged";
pub const RELEASED: &str = "pricing.repricing-halt.released";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 2] = [ENGAGED, RELEASED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["pricing."];
/// The prefix the handler's `extractIdFromStreamId` strips.
pub const HALT_STREAM_PREFIX: &str = "pricing.repricing-halt-";
/// The group's `ownedTables`. Its reset is replay-only: every write is
/// version guarded, so a replay converges over the kept rows.
pub const OWNED_TABLES: &[&str] = &["pricing_repricing_halts"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "pricing",
    target: "pricing",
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
    rejected: "repricing halt mutation rejected",
    interrupted: "repricing halt transaction interrupted",
};

pub const HALT_SQL: &str = r#"INSERT INTO pricing_repricing_halts AS halt
         (seller_account_id, engaged, engaged_at, released_at, updated_at, last_stream_version)
       VALUES ($1, $2, CASE WHEN $2 THEN $3::timestamptz END,
         CASE WHEN NOT $2 THEN $3::timestamptz END, $3, $4)
       ON CONFLICT (seller_account_id) DO UPDATE SET
         engaged = EXCLUDED.engaged,
         engaged_at = COALESCE(EXCLUDED.engaged_at, halt.engaged_at),
         released_at = COALESCE(EXCLUDED.released_at, halt.released_at),
         updated_at = EXCLUDED.updated_at,
         last_stream_version = EXCLUDED.last_stream_version
       WHERE halt.last_stream_version < EXCLUDED.last_stream_version"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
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
    /// The handler throws (`extractIdFromStreamId` on a stream outside
    /// `pricing.repricing-halt-`), which quarantines the stream.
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

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream, row.version).map(Some)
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

/// The write for a payload object. The handler builds its bind array in
/// order, so the stream id's throw comes before any bind is sent.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    stream_version: i64,
) -> Result<Statement, Stop> {
    // `event.type === "pricing.repricing-halt.engaged"`, a boolean bound as its text.
    let engaged = kind == ENGAGED;
    let seller = stream
        .strip_prefix(HALT_STREAM_PREFIX)
        .ok_or(Stop::Poison("streamId"))?;
    Ok(Statement {
        sql: HALT_SQL,
        values: vec![
            Some(seller.to_owned()),
            Some(engaged.to_string()),
            bind(data.get("changedAt"), "changedAt")?,
            Some(stream_version.to_string()),
        ],
    })
}
