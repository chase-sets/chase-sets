//! The leased Marketplace managed offer projection replay pass, its truncating recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored fact becomes the statement of the incumbent
//! `buildManagedOfferProjectionHandlers` with node-postgres's binds over
//! the passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.marketplace-managed-offer-projection";
pub const PROJECTION: &str = "marketplace-managed-offer-projection";
pub const CHECKPOINT: &str = "marketplace-managed-offer-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-managed-offer-projection";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 4] = [
    "marketplace.offer.managed-evaluated",
    "marketplace.offer.work-claimed",
    "marketplace.offer.work-progressed",
    "marketplace.offer.work-requested",
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["marketplace."];
/// The group's `ownedTables`, which its reset truncates together.
pub const OWNED_TABLES: &[&str] = &[
    "marketplace_managed_offer_work",
    "marketplace_managed_offer_audit",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE marketplace_managed_offer_work, marketplace_managed_offer_audit";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "marketplace",
    version: 1,
    revision: 2,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace managed offer mutation rejected",
    interrupted: "marketplace managed offer transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// Work as requested, claimed or progressed. It keeps the product it was requested for.
pub const WORK_SQL: &str = r#"INSERT INTO marketplace_managed_offer_work
      (work_id, catalog_item_id, product_id, status, available_at, last_stream_version, kind)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (work_id) DO UPDATE SET
      status = EXCLUDED.status, available_at = EXCLUDED.available_at, last_stream_version = EXCLUDED.last_stream_version,
      kind = EXCLUDED.kind
      WHERE marketplace_managed_offer_work.last_stream_version < EXCLUDED.last_stream_version"#;
/// An offer's latest managed evaluation.
pub const AUDIT_SQL: &str = r#"INSERT INTO marketplace_managed_offer_audit
        (offer_id, policy_id, status, reason, evidence, last_stream_version) VALUES ($1,$2,$3,$4,$5::jsonb,$6)
        ON CONFLICT (offer_id) DO UPDATE SET status=EXCLUDED.status, reason=EXCLUDED.reason,
        evidence=EXCLUDED.evidence, last_stream_version=EXCLUDED.last_stream_version
        WHERE marketplace_managed_offer_audit.last_stream_version < EXCLUDED.last_stream_version"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent handler itself never throws
/// over a parsed object payload; only PostgreSQL rejects its statements, which
/// quarantines the stream on both sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// An array or object where the incumbent binds a scalar. This port does
    /// not build node-postgres's text for one; the group stalls.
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

/// The incumbent's statement for a handled fact, `None` for another type.
/// The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let version = Some(row.version.to_string());
    let get = |name| bind(data, name);
    let (sql, values) = if kind == "marketplace.offer.managed-evaluated" {
        (
            AUDIT_SQL,
            vec![
                get("offerId")?,
                get("policyId")?,
                get("status")?,
                get("reason")?,
                // `JSON.stringify(undefined)` is undefined, bound as NULL.
                data.get("evidence").map(js::stringify),
                version,
            ],
        )
    } else {
        (
            WORK_SQL,
            vec![
                get("workId")?,
                get("catalogItemId")?,
                get("productId")?,
                get("status")?,
                get("availableAt")?,
                version,
                get("kind")?.or_else(|| Some("reaction".to_owned())),
            ],
        )
    };
    Ok(Some(Statement { sql, values }))
}
