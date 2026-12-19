//! The leased Ordering postage policy replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored policy fact becomes the statements of the
//! incumbent `buildPostagePolicyProjectionHandlers`, in its order, with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "ordering.ordering-postage-policy-projection";
pub const PROJECTION: &str = "ordering-postage-policy-projection";
pub const CHECKPOINT: &str = "ordering-postage-policy-projection:ordering:v1";
pub const LEASE: &str = "projection-group:ordering.ordering-postage-policy-projection";
pub const CREATED: &str = "ordering.postage-policy.created";
pub const REVISED: &str = "ordering.postage-policy.revised";
pub const ACTIVATED: &str = "ordering.postage-policy.activated";
pub const RETIRED: &str = "ordering.postage-policy.retired";
/// The worker graph's order (sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [ACTIVATED, CREATED, RETIRED, REVISED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["ordering."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "ordering_postage_policy_pages",
    "ordering_postage_policy_history",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "ordering",
    target: "ordering",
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
    rejected: "postage policy mutation rejected",
    interrupted: "postage policy transaction interrupted",
};

/// `insertHistory`.
pub const HISTORY_SQL: &str = r#"INSERT INTO ordering_postage_policy_history (
       policy_id,
       event_type,
       actor_user_id,
       reason,
       status,
       policy_version,
       payload,
       effective_from,
       effective_until,
       recorded_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10
     )"#;

/// The created handler's page upsert.
pub const UPSERT_SQL: &str = r#"INSERT INTO ordering_postage_policy_pages (
           policy_id,
           label,
           status,
           policy_version,
           payload,
           effective_from,
           effective_until,
           created_by_user_id,
           created_at,
           updated_at
         ) VALUES (
           $1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $9
         )
         ON CONFLICT (policy_id) DO UPDATE
         SET label = EXCLUDED.label,
             status = EXCLUDED.status,
             policy_version = EXCLUDED.policy_version,
             payload = EXCLUDED.payload,
             effective_from = EXCLUDED.effective_from,
             effective_until = EXCLUDED.effective_until,
             created_by_user_id = EXCLUDED.created_by_user_id,
             updated_at = EXCLUDED.updated_at"#;

/// The revised handler's page update.
pub const REVISE_SQL: &str = r#"UPDATE ordering_postage_policy_pages
         SET label = $2,
             policy_version = $3,
             payload = $4::jsonb,
             effective_from = $5,
             effective_until = $6,
             updated_at = $7
         WHERE policy_id = $1"#;

/// The activated and retired handlers' read of the page before its update.
pub const EXISTING_SQL: &str = r#"SELECT payload, effective_from, effective_until
         FROM ordering_postage_policy_pages
         WHERE policy_id = $1"#;

/// The activated handler's page update.
pub const ACTIVATE_SQL: &str = r#"UPDATE ordering_postage_policy_pages
         SET status = 'active',
             activation_reason = $2,
             activated_at = $3,
             retired_at = NULL,
             updated_at = $3
         WHERE policy_id = $1"#;

/// The retired handler's page update.
pub const RETIRE_SQL: &str = r#"UPDATE ordering_postage_policy_pages
         SET status = 'retired',
             retired_at = $2,
             updated_at = $2
         WHERE policy_id = $1"#;

/// One statement and its binds: `None` is SQL NULL, otherwise the text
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
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls rather than write a
    /// different text.
    Bind(&'static str),
    /// The handler throws (reading `policyVersion` of an absent or null
    /// payload), which quarantines the stream.
    Poison(&'static str),
}

/// What a stored fact does, in the incumbent's order.
#[derive(Debug, PartialEq)]
pub enum Plan {
    /// Created or revised: the page write, then its history row.
    Write([Statement; 2]),
    /// Activated or retired: read the page (`EXISTING_SQL` with `policy`),
    /// update it, then, only when the read found a row, append the history
    /// row `Transition::history` builds from that row.
    Transition {
        policy: Option<String>,
        update: Statement,
        history: Transition,
    },
}

/// The history row of an activation or retirement, less the page's values.
#[derive(Debug, PartialEq)]
pub struct Transition {
    policy: Option<String>,
    event_type: &'static str,
    actor: Option<String>,
    reason: Option<String>,
    status: &'static str,
    recorded_at: String,
}

impl Transition {
    /// The history row from the page node-postgres read: its `payload`
    /// parsed from JSONB and its times as the `Date`s node-postgres parsed
    /// (whole milliseconds), which it binds back as the same instants.
    pub fn history(
        &self,
        payload: &Value,
        effective_from: Option<String>,
        effective_until: Option<String>,
    ) -> Result<Statement, Stop> {
        Ok(Statement {
            sql: HISTORY_SQL,
            values: vec![
                self.policy.clone(),
                Some(self.event_type.to_owned()),
                self.actor.clone(),
                self.reason.clone(),
                Some(self.status.to_owned()),
                policy_version(Some(payload))?,
                Some(js::stringify(payload)),
                effective_from,
                effective_until,
                Some(self.recorded_at.clone()),
            ],
        })
    }
}

/// The incumbent's statements for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let field = |key| bind(data, key);
    let recorded = Some(row.recorded_at.clone());
    if kind == CREATED || kind == REVISED {
        // `data.payload.policyVersion` throws on an absent or null payload
        // before any statement runs.
        let payload = match data.get("payload") {
            None | Some(Value::Null) => return Err(Stop::Poison("payload")),
            Some(payload) => payload,
        };
        let version = policy_version(Some(payload))?;
        let json = Some(js::stringify(payload));
        let (from, until) = (field("effectiveFrom")?, field("effectiveUntil")?);
        let page = if kind == CREATED {
            Statement {
                sql: UPSERT_SQL,
                values: vec![
                    field("policyId")?,
                    field("label")?,
                    field("status")?,
                    version.clone(),
                    json.clone(),
                    from.clone(),
                    until.clone(),
                    field("createdByUserId")?,
                    recorded.clone(),
                ],
            }
        } else {
            Statement {
                sql: REVISE_SQL,
                values: vec![
                    field("policyId")?,
                    field("label")?,
                    version.clone(),
                    json.clone(),
                    from.clone(),
                    until.clone(),
                    recorded.clone(),
                ],
            }
        };
        let (event_type, actor) = if kind == CREATED {
            ("created", "createdByUserId")
        } else {
            ("revised", "revisedByUserId")
        };
        let history = Statement {
            sql: HISTORY_SQL,
            values: vec![
                field("policyId")?,
                Some(event_type.to_owned()),
                field(actor)?,
                None,
                Some("draft".to_owned()),
                version,
                json,
                from,
                until,
                recorded,
            ],
        };
        return Ok(Some(Plan::Write([page, history])));
    }
    let activated = kind == ACTIVATED;
    let policy = field("policyId")?;
    let update = if activated {
        Statement {
            sql: ACTIVATE_SQL,
            values: vec![policy.clone(), field("activationReason")?, recorded.clone()],
        }
    } else {
        Statement {
            sql: RETIRE_SQL,
            values: vec![policy.clone(), recorded.clone()],
        }
    };
    let (event_type, actor, reason, status) = if activated {
        (
            "activated",
            "activatedByUserId",
            "activationReason",
            "active",
        )
    } else {
        ("retired", "retiredByUserId", "retirementReason", "retired")
    };
    Ok(Some(Plan::Transition {
        policy: policy.clone(),
        update,
        history: Transition {
            policy,
            event_type,
            actor: field(actor)?,
            reason: field(reason)?,
            status,
            recorded_at: row.recorded_at.clone(),
        },
    }))
}

/// `payload.policyVersion` as node-postgres binds it: a property of an
/// object, and undefined (SQL NULL) on any other value.
fn policy_version(payload: Option<&Value>) -> Result<Option<String>, Stop> {
    match payload {
        Some(Value::Object(fields)) => bind(fields, "policyVersion"),
        _ => Ok(None),
    }
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}
