//! The leased Settlement protection coverage replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored coverage fact
//! becomes the writes of the incumbent `buildProtectionCoverageProjectionHandlers`
//! with the values node-postgres would bind. See the README for what it does not
//! cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.settlement-protection-coverage-projection";
pub const PROJECTION: &str = "settlement-protection-coverage-projection";
pub const CHECKPOINT: &str = "settlement-protection-coverage-projection:settlement:v1";
pub const LEASE: &str = "projection-group:settlement.settlement-protection-coverage-projection";
pub const RESERVED: &str = "settlement.protection-coverage.reserved.v1";
pub const SETTLED: &str = "settlement.protection-coverage.settled.v1";
pub const RELEASED: &str = "settlement.protection-coverage.released.v1";
pub const EXPIRED: &str = "settlement.protection-coverage.expired.v1";
pub const REJECTED: &str = "settlement.protection-coverage.rejected.v1";
pub const RECOVERY_POSTED: &str = "settlement.protection-coverage.recovery-posted.v1";
/// The worker graph's order (the handler keys sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [
    EXPIRED,
    RECOVERY_POSTED,
    REJECTED,
    RELEASED,
    RESERVED,
    SETTLED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["settlement."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "settlement_protection_coverage",
    "settlement_protection_coverage_rejections",
    "settlement_protection_coverage_recoveries",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE settlement_protection_coverage, settlement_protection_coverage_rejections, settlement_protection_coverage_recoveries";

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
    rejected: "protection coverage mutation rejected",
    interrupted: "protection coverage transaction interrupted",
};

pub const RESERVED_SQL: &str = r#"INSERT INTO settlement_protection_coverage (
           coverage_id, remedy_id, support_request_id, currency_code,
           reserved_amount, consumed_amount, released_amount, status,
           refund_id, policy_version, reason_code, reserved_at, terminal_at,
           updated_at, last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, 0, 0, 'reserved', NULL, $6, NULL, $7, NULL, $7, $8)
         ON CONFLICT (coverage_id) DO UPDATE
         SET remedy_id = EXCLUDED.remedy_id,
             support_request_id = EXCLUDED.support_request_id,
             currency_code = EXCLUDED.currency_code,
             reserved_amount = EXCLUDED.reserved_amount,
             policy_version = EXCLUDED.policy_version,
             reserved_at = EXCLUDED.reserved_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE settlement_protection_coverage.last_stream_version < EXCLUDED.last_stream_version"#;

pub const SETTLED_SQL: &str = r#"UPDATE settlement_protection_coverage
         SET status = 'settled',
             consumed_amount = $2,
             refund_id = $3,
             terminal_at = $4,
             updated_at = $4,
             last_stream_version = $5
         WHERE coverage_id = $1
           AND last_stream_version < $5"#;

pub const REJECTED_SQL: &str = r#"INSERT INTO settlement_protection_coverage_rejections (
           coverage_id, remedy_id, support_request_id, requested_amount,
           currency_code, reason_code, idempotency_key, rejected_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (coverage_id, idempotency_key) DO NOTHING"#;

pub const RECOVERY_SQL: &str = r#"INSERT INTO settlement_protection_coverage_recoveries (
           recovery_id, coverage_id, remedy_id, recovered_item_id, return_shipment_id,
           recovery_type, gross_amount, cost_amount, net_amount, currency_code,
           policy_version, evidence_references, causation_id, recovered_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
         ON CONFLICT (recovery_id) DO NOTHING"#;

pub const RECOVERY_TOTALS_SQL: &str = r#"UPDATE settlement_protection_coverage
         SET recovered_gross_amount = recovered_gross_amount + $2,
             recovery_cost_amount = recovery_cost_amount + $3,
             recovered_net_amount = recovered_net_amount + $4,
             updated_at = $5,
             last_stream_version = $6
         WHERE coverage_id = $1 AND last_stream_version < $6"#;

pub const TERMINATION_SQL: &str = r#"UPDATE settlement_protection_coverage
     SET status = $2,
         released_amount = $3,
         reason_code = $4,
         terminal_at = $5,
         updated_at = $5,
         last_stream_version = $6
     WHERE coverage_id = $1
       AND last_stream_version < $6
       AND status = 'reserved'"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent's handler does with a fact.
#[derive(Debug, PartialEq)]
pub enum Plan {
    /// Its statements, in order, in the fact's transaction.
    Writes(Vec<Statement>),
    /// It throws before any write: a settled fact whose `allocation` is
    /// undefined or null, where `data.allocation.platformFundedAmount` is a
    /// TypeError. The stream is quarantined on both sides.
    Throws,
}

/// A fact this port does not write. The incumbent applies or refuses each of
/// these itself; the native group stalls rather than guessing.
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

/// The incumbent's writes for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stall> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stall::Data)?;
    plan_data(&row.kind, data, row.version)
}

/// The writes for a payload object of type `kind`; `stream_version` is
/// `event.streamVersion`.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream_version: i64,
) -> Result<Option<Plan>, Stall> {
    let member = |name: &'static str| bind(data.get(name), name);
    let version = || Some(stream_version.to_string());
    let one = |sql, values| Ok(Some(Plan::Writes(vec![Statement { sql, values }])));
    match kind {
        RESERVED => one(
            RESERVED_SQL,
            vec![
                member("coverageId")?,
                member("remedyId")?,
                member("supportRequestId")?,
                member("currencyCode")?,
                member("reservedAmount")?,
                member("policyVersion")?,
                member("occurredAt")?,
                version(),
            ],
        ),
        SETTLED => {
            // The array is built before node-postgres prepares any value, so
            // the TypeError comes first.
            let funded = match data.get("allocation") {
                None | Some(Value::Null) => return Ok(Some(Plan::Throws)),
                Some(Value::Object(allocation)) => allocation.get("platformFundedAmount"),
                // A string, number, boolean or array has no such member.
                Some(_) => None,
            };
            one(
                SETTLED_SQL,
                vec![
                    member("coverageId")?,
                    bind(funded, "allocation.platformFundedAmount")?,
                    member("refundId")?,
                    member("occurredAt")?,
                    version(),
                ],
            )
        }
        RELEASED | EXPIRED => one(
            TERMINATION_SQL,
            vec![
                member("coverageId")?,
                Some(
                    if kind == RELEASED {
                        "released"
                    } else {
                        "expired"
                    }
                    .to_owned(),
                ),
                member("releasedAmount")?,
                member("reasonCode")?,
                member("occurredAt")?,
                version(),
            ],
        ),
        REJECTED => one(
            REJECTED_SQL,
            vec![
                member("coverageId")?,
                member("remedyId")?,
                member("supportRequestId")?,
                member("requestedAmount")?,
                member("currencyCode")?,
                member("reasonCode")?,
                member("idempotencyKey")?,
                member("occurredAt")?,
            ],
        ),
        RECOVERY_POSTED => {
            let recovery = Statement {
                sql: RECOVERY_SQL,
                values: vec![
                    member("recoveryId")?,
                    member("coverageId")?,
                    member("remedyId")?,
                    member("recoveredItemId")?,
                    member("returnShipmentId")?,
                    member("recoveryType")?,
                    member("grossAmount")?,
                    member("costAmount")?,
                    member("netAmount")?,
                    member("currencyCode")?,
                    member("policyVersion")?,
                    // `JSON.stringify(data.evidenceReferences)`: undefined
                    // stays undefined (NULL); the jsonb column ignores member
                    // order, so any JSON text of the value stores the same.
                    data.get("evidenceReferences").map(js::stringify),
                    member("causationId")?,
                    member("occurredAt")?,
                ],
            };
            let totals = Statement {
                sql: RECOVERY_TOTALS_SQL,
                values: vec![
                    member("coverageId")?,
                    member("grossAmount")?,
                    member("costAmount")?,
                    member("netAmount")?,
                    member("occurredAt")?,
                    version(),
                ],
            };
            Ok(Some(Plan::Writes(vec![recovery, totals])))
        }
        _ => Ok(None),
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
