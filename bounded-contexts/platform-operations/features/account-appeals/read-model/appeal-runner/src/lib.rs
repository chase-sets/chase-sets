//! The leased Platform Operations account appeal projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored appeal fact
//! becomes the reads and writes of the incumbent
//! `buildAccountAppealProjectionHandlers`, in its order and with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "platform-operations.account-appeal-projection";
pub const PROJECTION: &str = "account-appeal-projection";
pub const CHECKPOINT: &str = "account-appeal-projection:platform-operations:v1";
pub const LEASE: &str = "projection-group:platform-operations.account-appeal-projection";
pub const FILED: &str = "platform-operations.account-appeal.filed";
pub const REVIEW_STARTED: &str = "platform-operations.account-appeal.review-started";
pub const OUTCOME_RECORDED: &str = "platform-operations.account-appeal.outcome-recorded";
pub const WITHDRAWN: &str = "platform-operations.account-appeal.withdrawn";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [FILED, REVIEW_STARTED, OUTCOME_RECORDED, WITHDRAWN];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "platform_operations_account_appeal_seller_history",
    "platform_operations_account_appeal_operator_history",
];
/// `ACCOUNT_APPEAL_STREAM_PREFIX`.
pub const STREAM_PREFIX: &str = "platform-operations.account-appeal-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "platform-operations",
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
    rejected: "account appeal mutation rejected",
    interrupted: "account appeal transaction interrupted",
};

// The incumbent's statement templates, verbatim: node-postgres sends the
// template text as written.

/// `projectionVersion` over the seller history (the table name is interpolated into
/// the template, so node-postgres sends this text).
pub const SELLER_VERSION_SQL: &str = r#"SELECT stream_version FROM platform_operations_account_appeal_seller_history WHERE appeal_id = $1"#;

/// `projectionVersion` over the operator history.
pub const OPERATOR_VERSION_SQL: &str = r#"SELECT stream_version FROM platform_operations_account_appeal_operator_history WHERE appeal_id = $1"#;

/// `projectionAppealId`: the appeal a transition's stream key names, by appeal id
/// or by the action it appeals. It has no order; the first row returned wins.
pub const APPEAL_ID_SQL: &str = r#"SELECT appeal_id
       FROM platform_operations_account_appeal_seller_history
      WHERE appeal_id = $1 OR appealable_action_id = $1"#;

/// `insertFiled`: the seller row.
pub const SELLER_INSERT_SQL: &str = r#"INSERT INTO platform_operations_account_appeal_seller_history
       (appeal_id, tenant_id, account_id, appealable_action_id, appealable_action_source,
        appealable_action_source_stream_id, appealable_action_source_stream_version, statement,
        filed_by_user_id, status, outcome, rationale, stream_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)"#;

/// `insertFiled`: the operator row, with no note or operator.
pub const OPERATOR_INSERT_SQL: &str = r#"INSERT INTO platform_operations_account_appeal_operator_history
       (appeal_id, tenant_id, account_id, appealable_action_id, appealable_action_source,
        appealable_action_source_stream_id, appealable_action_source_stream_version, statement,
        filed_by_user_id, status, outcome, rationale, stream_version, note, operator_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)"#;

/// `updateTransition`: the seller row, behind its version barrier.
pub const SELLER_UPDATE_SQL: &str = r#"UPDATE platform_operations_account_appeal_seller_history
        SET status=$2, outcome=$3, rationale=$4, stream_version=$5
      WHERE appeal_id=$1 AND stream_version=$6"#;

/// `updateTransition`: the operator row, behind its version barrier.
pub const OPERATOR_UPDATE_SQL: &str = r#"UPDATE platform_operations_account_appeal_operator_history
        SET status=$2, outcome=$3, rationale=$4, stream_version=$5, note=$6, operator_user_id=$7
      WHERE appeal_id=$1 AND stream_version=$8"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent handler does with a fact before its reads decide the rest.
#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    /// The handler throws before any read: a stream outside the appeal
    /// prefix or with an empty appeal id, or a filing without a nonempty text
    /// appeal id or not at stream version 1. Its strict-per-stream policy
    /// quarantines the stream, and so does this port.
    Throw,
    /// A filing: read the seller version of `appeal`, then insert both rows
    /// when there is none (see `filed` and `inserts`).
    File {
        appeal: String,
        data: Map<String, Value>,
    },
    /// A transition: resolve the appeal `key` names, read both versions,
    /// then update both rows (see `decide` and `Change::updates`).
    Transition {
        key: String,
        version: i64,
        change: Change,
    },
}

/// A transition's new status and the operator's fields.
#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub status: String,
    pub outcome: Option<String>,
    pub rationale: Option<String>,
    pub note: Option<String>,
    pub operator: Option<String>,
}

impl Change {
    fn status(status: &str) -> Self {
        Self {
            status: status.to_owned(),
            outcome: None,
            rationale: None,
            note: None,
            operator: None,
        }
    }

    /// `updateTransition`'s two updates for `appeal` at `version`, each of
    /// which must update exactly one row.
    pub fn updates(&self, appeal: &str, version: i64) -> [Statement; 2] {
        let appeal = Some(appeal.to_owned());
        let current = Some(version.to_string());
        let previous = Some((version - 1).to_string());
        [
            Statement {
                sql: SELLER_UPDATE_SQL,
                values: vec![
                    appeal.clone(),
                    Some(self.status.clone()),
                    self.outcome.clone(),
                    self.rationale.clone(),
                    current.clone(),
                    previous.clone(),
                ],
            },
            Statement {
                sql: OPERATOR_UPDATE_SQL,
                values: vec![
                    appeal,
                    Some(self.status.clone()),
                    self.outcome.clone(),
                    self.rationale.clone(),
                    current,
                    self.note.clone(),
                    self.operator.clone(),
                    previous,
                ],
            },
        ]
    }
}

/// `assertProjectionVersion`'s verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Apply,
    Noop,
    Throw,
}

/// `assertProjectionVersion` over the stored seller and operator versions.
pub fn decide(seller: Option<i32>, operator: Option<i32>, version: i64) -> Decision {
    match (seller, operator) {
        (Some(s), Some(o)) if i64::from(s) >= version && i64::from(o) >= version => Decision::Noop,
        (Some(s), Some(o)) if s == o && i64::from(s) == version - 1 => Decision::Apply,
        _ => Decision::Throw,
    }
}

/// A filing that finds a seller row: done when it is at version 1 or later,
/// otherwise a version gap (a throw).
pub fn filed(existing: i32) -> Decision {
    if existing >= 1 {
        Decision::Noop
    } else {
        Decision::Throw
    }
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
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(value: Option<&Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}

/// JavaScript's `String(value)` for a parsed JSON member, `None` being
/// undefined.
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                item => js_string(Some(item)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(value) => js::stringify(value),
    }
}

/// `insertFiled`'s two inserts, or `None` when reading
/// `data.action.appealableActionId` throws (a null or missing action). Any
/// other non-object action has none of the members, so each binds NULL.
pub fn inserts(appeal: &str, data: &Map<String, Value>) -> Result<Option<[Statement; 2]>, Stop> {
    let action = match data.get("action") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::Object(members)) => Some(members),
        Some(_) => None,
    };
    let member = |key: &'static str| bind(data.get(key), key);
    let of_action = |key: &'static str| bind(action.and_then(|a| a.get(key)), key);
    let values = vec![
        Some(appeal.to_owned()),
        member("tenantId")?,
        member("accountId")?,
        of_action("appealableActionId")?,
        of_action("source")?,
        of_action("sourceStreamId")?,
        of_action("sourceStreamVersion")?,
        member("statement")?,
        member("filedByUserId")?,
        Some("filed".to_owned()),
        None,
        None,
        Some("1".to_owned()),
    ];
    let mut operator = values.clone();
    operator.extend([None, None]);
    Ok(Some([
        Statement {
            sql: SELLER_INSERT_SQL,
            values,
        },
        Statement {
            sql: OPERATOR_INSERT_SQL,
            values: operator,
        },
    ]))
}

/// The incumbent's first decision for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // `appealIdFromStream` runs first for every type.
    let key = match row.stream.strip_prefix(STREAM_PREFIX) {
        Some(key) if !key.is_empty() => key.to_owned(),
        _ => return Ok(Some(Plan::Throw)),
    };
    let change = match kind {
        FILED => {
            return Ok(Some(match data.get("appealId") {
                Some(Value::String(appeal)) if !appeal.is_empty() && row.version == 1 => {
                    Plan::File {
                        appeal: appeal.clone(),
                        data: data.clone(),
                    }
                }
                _ => Plan::Throw,
            }));
        }
        REVIEW_STARTED => Change::status("in-review"),
        WITHDRAWN => Change::status("withdrawn"),
        _ => {
            let outcome = js_string(data.get("outcome"));
            Change {
                status: outcome.clone(),
                outcome: Some(outcome),
                rationale: Some(js_string(data.get("rationale"))),
                note: Some(js_string(data.get("note"))),
                operator: Some(js_string(data.get("operatorUserId"))),
            }
        }
    };
    Ok(Some(Plan::Transition {
        key,
        version: row.version,
        change,
    }))
}
