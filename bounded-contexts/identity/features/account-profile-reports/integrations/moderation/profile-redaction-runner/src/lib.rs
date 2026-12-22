//! The leased pass of Identity's reaction to an operator's redaction of a
//! reported account's display name, its replay-only recovery and the operator's
//! blocked-stream retry. No bootstrap, readiness or serving change. The
//! account's stream is read, folded and decided as the incumbent handler,
//! `evolveAccount` and `decideProfileDisplayNameRedaction` do, and the two
//! events it decides are appended together. See the README for what it does not
//! cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay,
    time::{self, Parsed},
};
use chase_sets_reported_content_facts::{Unread, action_recorded, strict_ulid};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.profile-redaction-reaction";
pub const PROJECTION: &str = "identity-profile-redaction-reaction";
pub const CHECKPOINT: &str = "identity-profile-redaction-reaction:platform-operations:v1";
pub const LEASE: &str = "projection-group:identity.identity-profile-redaction-reaction";
pub const ACTION_RECORDED: &str = "platform-operations.reported-content.action-recorded";
pub const EVENT_TYPES: [&str; 1] = [ACTION_RECORDED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

const CREATED: &str = "identity.account.created";
pub const REDACTED: &str = "identity.account.display-name-redacted";
pub const PROFILE_UPDATED: &str = "identity.account.profile-updated";
/// `redactedAccountDisplayName`.
const REDACTED_NAME: &str = "Name removed";
/// The incumbent's `readCompleteStream` bound on an account's history.
pub const HISTORY_MAX: i64 = 10_000;

/// `accountEnforcementReasonCodes`.
const REASONS: [&str; 6] = [
    "policy-violation",
    "fulfillment-failure",
    "payment-risk",
    "identity-verification",
    "seller-requested",
    "operator-other",
];
/// `accountEnforcementReversalReasonCodes`.
const REVERSAL_REASONS: [&str; 4] = [
    "appeal-upheld",
    "issue-resolved",
    "operator-error",
    "operator-other",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "identity",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "identity profile redaction reaction rejected",
    interrupted: "identity profile redaction reaction transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's reader or handler throws, which quarantines the stream.
    Poison,
    /// A stored value this port does not evaluate: a time before the year 1000
    /// or a badge that is not text. The group stalls.
    Unported,
}

impl From<Unread> for Stop {
    fn from(unread: Unread) -> Self {
        match unread {
            Unread::Refused => Self::Poison,
            Unread::Time => Self::Unported,
        }
    }
}

/// The redaction an operator's action asks of an account.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Command {
    pub account: String,
    pub action: String,
    /// The operator the record names. The incumbent redacts only for the user
    /// who recorded the action.
    pub operator: String,
    /// When the action was recorded, in milliseconds.
    pub recorded_at: i64,
}

impl Command {
    /// The account's stream.
    pub fn stream(&self) -> String {
        format!("identity.account-{}", self.account)
    }
    /// The eligibility scope the incumbent locks before it reads the account.
    pub fn scope(&self, tenant: &str) -> Value {
        json!(["identity", tenant, "account", self.account])
    }
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

fn refuse(refused: bool) -> Result<(), Stop> {
    if refused { Err(Stop::Poison) } else { Ok(()) }
}

/// `Date.parse` of a stored time.
fn ms(text: &str) -> Result<i64, Stop> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN | Parsed::Unknown => Err(Stop::Unported),
    }
}

/// The incumbent handler's command for a stored fact, `None` for another type,
/// target or action, or a record without an operator.
pub fn command(row: &Fact) -> Result<Option<Command>, Stop> {
    if row.kind != ACTION_RECORDED {
        return Ok(None);
    }
    let recorded = action_recorded(row.payload.as_object().ok_or(Stop::Data)?)?;
    if recorded.target_type != "account-profile" || recorded.action != "redact-profile-display-name"
    {
        return Ok(None);
    }
    let recorded_at = ms(&recorded.recorded_at)?;
    Ok(recorded.operator.map(|operator| Command {
        account: recorded.target_id,
        action: recorded.action_id,
        operator,
        recorded_at,
    }))
}

/// Strict equality of two stored members, `None` for undefined. Two objects or
/// lists read from two events are never the same one.
fn strictly_equal(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        _ => a == b,
    }
}

/// `latestDisplayNameChange`: `None` while no event has changed the name, which
/// the incumbent reads as after every action.
fn name_changed_at(history: &[Fact]) -> Result<Option<i64>, Stop> {
    let mut name = None;
    let mut changed_at = None;
    for event in history {
        if !matches!(event.kind.as_str(), CREATED | PROFILE_UPDATED) {
            continue;
        }
        let next = event.payload.get("displayName");
        if !strictly_equal(next, name) {
            name = next;
            changed_at = Some(ms(&event.recorded_at)?);
        }
    }
    Ok(changed_at)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Status {
    Active,
    Suspended,
    Closed,
}

/// One enforcement action. A closed reference holds only its support request.
#[derive(PartialEq, Eq)]
struct Enforcement<'a> {
    /// The status it sets, which also tells its kind.
    status: Status,
    id: &'a str,
    reason: &'a str,
    request: Option<&'a str>,
}

/// The parts of `AccountState` a redaction reads.
struct Account<'a> {
    /// `state.id` and `state.name` as stored, `None` where that is undefined.
    id: Option<&'a Value>,
    name: Option<&'a Value>,
    status: Status,
    last: Option<Enforcement<'a>>,
    used: Vec<&'a str>,
}

/// A plain object with exactly these members.
fn closed<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Map<String, Value>, Stop> {
    value
        .as_object()
        .filter(|data| data.len() == keys.len() && keys.iter().all(|key| data.contains_key(*key)))
        .ok_or(Stop::Poison)
}

/// `parseAccountEnforcementEventData`: `None` for an event with no members,
/// which predates enforcement records.
fn enforcement(data: &Value, status: Status) -> Result<Option<Enforcement<'_>>, Stop> {
    if data.as_object().is_some_and(Map::is_empty) {
        return Ok(None);
    }
    let id = |value: &'_ Value, prefix| value.as_str().is_some_and(|id| strict_ulid(id, prefix));
    let record = &closed(data, &["enforcement"])?["enforcement"];
    let record = closed(
        record,
        &["version", "enforcementActionId", "reason", "reference"],
    )?;
    refuse(record["version"].as_f64() != Some(1.0))?;
    refuse(!id(&record["enforcementActionId"], "enf"))?;
    let allowed: &[&str] = match status {
        Status::Active => &REVERSAL_REASONS,
        Status::Suspended | Status::Closed => &REASONS,
    };
    let reason = record["reason"].as_str().unwrap_or("");
    refuse(!allowed.contains(&reason))?;
    let request = match &record["reference"] {
        Value::Null => None,
        reference => {
            let reference = closed(reference, &["kind", "supportRequestId"])?;
            refuse(reference["kind"] != "support-request")?;
            refuse(!id(&reference["supportRequestId"], "sup"))?;
            reference["supportRequestId"].as_str()
        }
    };
    Ok(Some(Enforcement {
        status,
        id: record["enforcementActionId"].as_str().ok_or(Stop::Poison)?,
        reason,
        request,
    }))
}

impl<'a> Account<'a> {
    /// `evolveAccountEnforcement`. The same action again changes nothing.
    fn enforced(&mut self, data: &'a Value, status: Status) -> Result<(), Stop> {
        let Some(action) = enforcement(data, status)? else {
            self.status = status;
            return Ok(());
        };
        if self.last.as_ref() == Some(&action) {
            return Ok(());
        }
        refuse(self.used.contains(&action.id))?;
        refuse(match status {
            Status::Suspended => self.status != Status::Active,
            Status::Active => self.status != Status::Suspended,
            Status::Closed => self.status == Status::Closed,
        })?;
        self.status = status;
        self.used.push(action.id);
        self.last = Some(action);
        Ok(())
    }
}

/// `evolveAccount` over the account's stream, with every check it throws on.
fn fold(history: &[Fact]) -> Result<Account<'_>, Stop> {
    let mut account = Account {
        id: Some(&Value::Null),
        name: Some(&Value::Null),
        status: Status::Active,
        last: None,
        used: Vec::new(),
    };
    for event in history {
        let data = &event.payload;
        match event.kind.as_str() {
            CREATED => {
                account = Account {
                    id: data.get("accountId"),
                    name: data.get("name"),
                    status: Status::Active,
                    last: None,
                    used: Vec::new(),
                };
            }
            PROFILE_UPDATED => account.name = data.get("name"),
            "identity.account.suspended" => account.enforced(data, Status::Suspended)?,
            "identity.account.reactivated" => account.enforced(data, Status::Active)?,
            "identity.account.closed" => account.enforced(data, Status::Closed)?,
            // The incumbent sorts badges by `localeCompare`, which throws on
            // some values that are not text and never sees others.
            "identity.account.badge-assigned" => {
                if data.get("badgeKey").is_some_and(|badge| !badge.is_string()) {
                    return Err(Stop::Unported);
                }
            }
            REDACTED
            | "identity.account.founders-window-opened"
            | "identity.account.badge-removed" => {}
            _ => return Err(Stop::Poison),
        }
    }
    Ok(account)
}

/// The events a command decides over its account's complete history, none for
/// one that changes nothing. `foreign` is whether any of that history belongs
/// to another tenant than the action.
pub fn decide(history: &[Fact], foreign: bool, command: &Command) -> Result<Vec<Decision>, Stop> {
    // The incumbent's stream read throws on a payload that is not an object
    // before the handler looks at any event.
    refuse(!history.iter().all(|event| event.payload.is_object()))?;
    if history.is_empty() || foreign {
        return Ok(Vec::new());
    }
    let action = json!(command.action);
    // A replay finds its own redaction before it folds anything.
    if history
        .iter()
        .any(|event| event.kind == REDACTED && event.payload.get("actionId") == Some(&action))
    {
        return Ok(Vec::new());
    }
    let account = fold(history)?;
    if account.id != Some(&json!(command.account)) || account.status == Status::Closed {
        return Ok(Vec::new());
    }
    // The owner wins a tie: only a name set before the action is redacted.
    if name_changed_at(history)?.is_none_or(|changed| changed >= command.recorded_at) {
        return Ok(Vec::new());
    }
    refuse(account.name == Some(&Value::Null))?;
    let mut profile = Map::new();
    if let Some(name) = account.name {
        profile.insert("name".to_owned(), name.clone());
    }
    profile.insert("displayName".to_owned(), json!(REDACTED_NAME));
    Ok(vec![
        Decision {
            kind: REDACTED,
            payload: json!({ "actionId": command.action, "operatorUserId": command.operator }),
        },
        Decision {
            kind: PROFILE_UPDATED,
            payload: Value::Object(profile),
        },
    ])
}
