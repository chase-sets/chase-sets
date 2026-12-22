//! The leased Settlement payout review hold migration pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. Each change of an account's manual payout review badge
//! brings the account's payout review hold to the badge as it now stands: the
//! account's whole stream is folded, then the hold's, and the fact
//! `decidePayoutReviewHold` decides is appended. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.identity-payout-review-hold-migration";
pub const PROJECTION: &str = "settlement-payout-review-hold-migration";
pub const CHECKPOINT: &str = "settlement-payout-review-hold-migration:identity:v1";
pub const LEASE: &str = "projection-group:settlement.settlement-payout-review-hold-migration";
const ASSIGNED: &str = "identity.account.badge-assigned";
const REMOVED: &str = "identity.account.badge-removed";
pub const EVENT_TYPES: [&str; 2] = [ASSIGNED, REMOVED];
/// The projection writes no table. The facts it appends are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

const CREATED: &str = "identity.account.created";
/// The account aggregate's other facts, which leave its badges as they were.
const ELSEWHERE: [&str; 6] = [
    "identity.account.profile-updated",
    "identity.account.display-name-redacted",
    "identity.account.suspended",
    "identity.account.reactivated",
    "identity.account.closed",
    "identity.account.founders-window-opened",
];
const ACCOUNT_STREAM: &str = "identity.account-";
const BADGE: &str = "manual-payout-review";

pub const PLACED: &str = "settlement.payout-review-hold.placed";
pub const RELEASED: &str = "settlement.payout-review-hold.released";
const REASON: &str = "Migrated manual-payout-review badge";
const MIGRATION: &str = "badge-migration";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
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
    rejected: "settlement payout hold migration rejected",
    interrupted: "settlement payout hold migration transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The account's committed badge cannot be read. The incumbent calls that
    /// transient, so its group retries the fact.
    Unavailable,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
}

/// The account whose badge a stored fact changed, `None` for another badge or
/// type. Which way the badge went is not read here: `badged` says how it stands.
pub fn account(row: &Fact) -> Result<Option<&str>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    if data.get("badgeKey").and_then(Value::as_str) != Some(BADGE) {
        return Ok(None);
    }
    row.stream
        .strip_prefix(ACCOUNT_STREAM)
        .map(Some)
        .ok_or(Stop::Poison)
}

/// The badge as `evolveAccount` leaves it over the account's complete stream.
/// An account never created, or a fact the aggregate does not know, makes the
/// committed badge unavailable.
pub fn badged(history: &[Fact]) -> Result<bool, Stop> {
    let mut created = false;
    let mut badged = false;
    for event in history {
        let ours = || event.payload["badgeKey"] == BADGE;
        match event.kind.as_str() {
            CREATED => {
                created = truthy(&event.payload["accountId"]);
                badged = false;
            }
            ASSIGNED => badged |= ours(),
            REMOVED => badged &= !ours(),
            kind if ELSEWHERE.contains(&kind) => {}
            _ => return Err(Stop::Unavailable),
        }
    }
    if created {
        Ok(badged)
    } else {
        Err(Stop::Unavailable)
    }
}

/// `payoutReviewHoldStreamId`.
pub fn stream(account: &str) -> Result<String, Stop> {
    match js::trim(account) {
        "" => Err(Stop::Poison),
        account => Ok(format!("settlement.payout-review-hold-{account}")),
    }
}

/// The fact that brings the hold to the badge, or `None` when it already
/// agrees, or when an operator or a risk alert ever decided it.
pub fn decide(
    history: &[Fact],
    account: &str,
    badged: bool,
    source: &str,
) -> Result<Option<(&'static str, Value)>, Stop> {
    let mut active = false;
    for event in history {
        if event.payload["source"] != MIGRATION {
            return Ok(None);
        }
        active = event.kind == PLACED;
    }
    if active == badged {
        return Ok(None);
    }
    // The fold keeps the last fact's account, and null is as good as none.
    let holder = history.last().map(|event| event.payload.get("accountId"));
    if let Some(holder) = holder
        && holder != Some(&Value::Null)
        && holder.and_then(Value::as_str) != Some(account)
    {
        return Err(Stop::Poison);
    }
    let source = js::trim(source);
    if source.is_empty() {
        return Err(Stop::Poison);
    }
    let kind = if badged { PLACED } else { RELEASED };
    Ok(Some((
        kind,
        json!({
            "factSchemaVersion": 1,
            "accountId": js::trim(account),
            "reason": REASON,
            "source": MIGRATION,
            "sourceReference": source,
        }),
    )))
}

/// `Boolean(value)`.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}
