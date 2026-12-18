//! The leased Settlement payout readiness page replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored readiness fact
//! becomes the write of the incumbent `buildPayoutReadinessProjectionHandlers`
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.settlement-payout-readiness-projection";
pub const PROJECTION: &str = "settlement-payout-readiness-projection";
pub const CHECKPOINT: &str = "settlement-payout-readiness-projection:settlement:v1";
pub const LEASE: &str = "projection-group:settlement.settlement-payout-readiness-projection";
pub const RECORDED: &str = "settlement.payout-readiness.recorded";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [RECORDED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["settlement."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["settlement_payout_readiness_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE settlement_payout_readiness_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "settlement",
    target: "settlement",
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
    rejected: "payout readiness mutation rejected",
    interrupted: "payout readiness transaction interrupted",
};

pub const RECORDED_SQL: &str = r#"INSERT INTO settlement_payout_readiness_pages (
           account_id,
           status,
           missing_requirements,
           advisory_requirements,
           disabled_reason,
           requirements_deadline,
           provider_reference,
           contact_email,
           onboarding_status,
           transfer_capability_status,
           payout_capability_status,
           payout_destination_status,
           payout_destination_fingerprint,
           payout_destination_changed_at,
           payout_account_dashboard,
           losses_collector,
           fees_collector,
           requirements_collector,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
         ON CONFLICT (account_id) DO UPDATE
         SET status = EXCLUDED.status,
             missing_requirements = EXCLUDED.missing_requirements,
             advisory_requirements = EXCLUDED.advisory_requirements,
             disabled_reason = EXCLUDED.disabled_reason,
             requirements_deadline = EXCLUDED.requirements_deadline,
             provider_reference = EXCLUDED.provider_reference,
             contact_email = EXCLUDED.contact_email,
             onboarding_status = EXCLUDED.onboarding_status,
             transfer_capability_status = EXCLUDED.transfer_capability_status,
             payout_capability_status = EXCLUDED.payout_capability_status,
             payout_destination_status = EXCLUDED.payout_destination_status,
             payout_destination_fingerprint = EXCLUDED.payout_destination_fingerprint,
             payout_destination_changed_at = EXCLUDED.payout_destination_changed_at,
             payout_account_dashboard = EXCLUDED.payout_account_dashboard,
             losses_collector = EXCLUDED.losses_collector,
             fees_collector = EXCLUDED.fees_collector,
             requirements_collector = EXCLUDED.requirements_collector,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE settlement_payout_readiness_pages.last_stream_version < EXCLUDED.last_stream_version"#;

/// The members bound with a default when undefined or null, in placeholder
/// order after `contactEmail`, and their defaults.
pub const DEFAULTED: [(&str, &str); 4] = [
    ("onboardingStatus", "not-started"),
    ("transferCapabilityStatus", "inactive"),
    ("payoutCapabilityStatus", "inactive"),
    ("payoutDestinationStatus", "missing"),
];
/// The collector and dashboard members, bound after the destination's
/// fingerprint and change time, each defaulting to `unknown`.
pub const POSTURE: [&str; 4] = [
    "payoutAccountDashboard",
    "lossesCollector",
    "feesCollector",
    "requirementsCollector",
];

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent's handler reaches no throw
/// of its own, so every one of these stalls the group rather than
/// quarantining a stream; PostgreSQL's rejections still quarantine on both
/// sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stall {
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

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stall> {
    if row.kind != RECORDED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stall::Data)?;
    plan_data(data, row.version).map(Some)
}

/// The write for a payload object; `stream_version` is `event.streamVersion`.
pub fn plan_data(data: &Map<String, Value>, stream_version: i64) -> Result<Statement, Stall> {
    let member = |name: &'static str| bind(data.get(name), name);
    // `data[name] ?? fallback`.
    let or = |name: &'static str, fallback: &str| match data.get(name) {
        None | Some(Value::Null) => Ok(Some(fallback.to_owned())),
        value => bind(value, name),
    };
    let mut values = vec![
        member("accountId")?,
        member("status")?,
        Some(array_json(data.get("missingRequirements"))),
        Some(array_json(data.get("advisoryRequirements"))),
        member("disabledReason")?,
        member("requirementsDeadline")?,
        member("providerReference")?,
        member("contactEmail")?,
    ];
    for (name, fallback) in DEFAULTED {
        values.push(or(name, fallback)?);
    }
    values.push(member("payoutDestinationFingerprint")?);
    values.push(member("payoutDestinationChangedAt")?);
    for name in POSTURE {
        values.push(or(name, "unknown")?);
    }
    values.push(member("recordedAt")?);
    values.push(Some(stream_version.to_string()));
    Ok(Statement {
        sql: RECORDED_SQL,
        values,
    })
}

/// `JSON.stringify(Array.isArray(value) ? value : [])`.
fn array_json(value: Option<&Value>) -> String {
    match value {
        Some(list @ Value::Array(_)) => js::stringify(list),
        _ => "[]".to_owned(),
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stall`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stall> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stall::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stall::ObjectBind(name)),
    })
}
