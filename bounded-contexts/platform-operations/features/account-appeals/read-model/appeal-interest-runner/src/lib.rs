//! The leased registry of appealable enforcement actions: Identity's account
//! suspensions, reactivations and closures and Marketplace's listing removals
//! each name one enforcement action, and the registry keeps who it was taken
//! against and the fact that recorded it. Its two subscriptions run under the
//! group's one lease, with the group's replay-only reset-and-replay recovery
//! and the operator's blocked-stream retry of either member. No bootstrap,
//! wake or readiness. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use chase_sets_reported_content_runner::{
    Stop as Refused,
    facts::{self, closed, strict_ulid, support_request_id, version_one},
};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "platform-operations.account-appeal-interest-projection";
pub const PROJECTION: &str = "account-appeal-interest-projection";
pub const LEASE: &str = "projection-group:platform-operations.account-appeal-interest-projection";
pub const ACCOUNTS_KEY: &str = "account-appeal-interest-projection:identity:v1";
pub const LISTINGS_KEY: &str = "account-appeal-interest-projection:marketplace:v1";
pub const SUSPENDED: &str = "identity.account.suspended";
pub const REACTIVATED: &str = "identity.account.reactivated";
pub const CLOSED: &str = "identity.account.closed";
pub const OPERATOR_UNLISTED: &str = "marketplace.listing.operator-unlisted";
pub const AUTO_UNLISTED: &str = "marketplace.listing.auto-unlisted";
/// The worker graph's order, which each member's event page binds.
pub const ACCOUNTS_EVENT_TYPES: [&str; 3] = [SUSPENDED, REACTIVATED, CLOSED];
pub const LISTINGS_EVENT_TYPES: [&str; 2] = [OPERATOR_UNLISTED, AUTO_UNLISTED];
/// The subscriptions' manifest orders.
pub const ACCOUNTS_ORDER: u32 = 84;
pub const LISTINGS_ORDER: u32 = 85;
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: [&str; 1] = ["platform_operations_account_appealable_actions"];

const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";
const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// `accountEnforcementReasonCodes`.
pub const REASONS: [&str; 6] = [
    "policy-violation",
    "fulfillment-failure",
    "payment-risk",
    "identity-verification",
    "seller-requested",
    "operator-other",
];
/// `accountEnforcementReversalReasonCodes`.
pub const REVERSAL_REASONS: [&str; 4] = [
    "appeal-upheld",
    "issue-resolved",
    "operator-error",
    "operator-other",
];

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "platform-operations",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "appealable action mutation rejected",
        interrupted: "appealable action transaction interrupted",
    }
}

pub const ACCOUNTS: Replay = replay("identity", ACCOUNTS_KEY, &ACCOUNTS_EVENT_TYPES);
pub const LISTINGS: Replay = replay("marketplace", LISTINGS_KEY, &LISTINGS_EVENT_TYPES);

/// The incumbent's statements, verbatim, in the order it runs them.
pub const INSERT_SQL: &str = r#"INSERT INTO platform_operations_account_appealable_actions
       (appealable_action_id, owner_account_id, source, source_stream_id, source_stream_version)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (appealable_action_id) DO NOTHING
     RETURNING appealable_action_id"#;
pub const STORED_SQL: &str = r#"SELECT appealable_action_id, owner_account_id, source, source_stream_id, source_stream_version, conflict_state
     FROM platform_operations_account_appealable_actions
     WHERE appealable_action_id = $1"#;
/// Marks a row whose action was claimed again with another attribution.
pub const CONFLICTED_SQL: &str = r#"UPDATE platform_operations_account_appealable_actions
     SET conflict_state = 'conflicted'
     WHERE appealable_action_id = $1"#;

/// One enforcement action, who it was taken against and the fact recording it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Action {
    pub id: String,
    pub owner: String,
    pub source: String,
    pub stream: String,
    pub version: i64,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its member stalls on it.
    Data,
    /// The incumbent handler throws (a malformed record, or one that does not
    /// attribute its action completely), so the stream is quarantined on both
    /// sides.
    Poison,
    /// A listing removal's time in a form this port does not evaluate. The
    /// member stalls.
    Time,
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        match refused {
            Refused::Data => Self::Data,
            Refused::Poison => Self::Poison,
            Refused::Time | Refused::Coercion(_) => Self::Time,
        }
    }
}

type Data = Map<String, Value>;

fn refuse(refused: bool) -> Result<(), Stop> {
    if refused { Err(Stop::Poison) } else { Ok(()) }
}

/// `ownerAccountId`: an `acc_` id with something after the prefix and no
/// padding. Seeded accounts are valid owners, so it is not held to a ULID.
fn owner(value: &str) -> bool {
    value.strip_prefix("acc_").is_some_and(|id| !id.is_empty()) && js::trim(value) == value
}

/// `isAccountEnforcementReference`.
fn reference(value: Option<&Value>) -> Result<(), Stop> {
    match value {
        Some(Value::Null) => Ok(()),
        Some(Value::Object(reference)) => {
            closed(reference, &["kind", "supportRequestId"])?;
            let text = |key: &str| reference.get(key).and_then(Value::as_str);
            refuse(
                text("kind") != Some("support-request")
                    || !text("supportRequestId").is_some_and(support_request_id),
            )
        }
        _ => Err(Stop::Poison),
    }
}

/// `identityClaim`: the action's id and its owner, the account whose stream it
/// is. Exactly empty data predates enforcement records and names no action.
fn account_claim<'a>(
    data: &'a Data,
    kind: &str,
    stream: &'a str,
) -> Result<Option<(&'a str, &'a str)>, Stop> {
    if data.is_empty() {
        return Ok(None);
    }
    closed(data, &["enforcement"])?;
    let enforcement = data
        .get("enforcement")
        .and_then(Value::as_object)
        .ok_or(Stop::Poison)?;
    closed(
        enforcement,
        &["version", "enforcementActionId", "reason", "reference"],
    )?;
    refuse(!version_one(enforcement))?;
    let reasons: &[&str] = if kind == REACTIVATED {
        &REVERSAL_REASONS
    } else {
        &REASONS
    };
    let text = |key: &str| enforcement.get(key).and_then(Value::as_str);
    refuse(!text("reason").is_some_and(|reason| reasons.contains(&reason)))?;
    reference(enforcement.get("reference"))?;
    let id = text("enforcementActionId")
        .filter(|id| strict_ulid(id, "enf"))
        .ok_or(Stop::Poison)?;
    let account = stream
        .strip_prefix(ACCOUNT_STREAM_PREFIX)
        .ok_or(Stop::Poison)?;
    Ok(Some((id, account)))
}

/// `marketplaceClaim`. An automatic removal without an enforcement record is
/// historical and names no action, whatever else it holds.
fn listing_claim(data: &Data, kind: &str) -> Result<Option<facts::Enforcement>, Stop> {
    if kind == OPERATOR_UNLISTED {
        return Ok(Some(facts::operator_unlisted(data)?));
    }
    if !data.contains_key("listingEnforcement") {
        return Ok(None);
    }
    Ok(facts::auto_unlisted(data)?.enforcement)
}

/// `appealableActionFromEvent`: the action a stored fact names, `None` for one
/// that names none and for another type.
pub fn action(fact: &Fact) -> Result<Option<Action>, Stop> {
    let kind = fact.kind.as_str();
    let account = ACCOUNTS_EVENT_TYPES.contains(&kind);
    if !account && !LISTINGS_EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = fact.payload.as_object().ok_or(Stop::Data)?;
    let claim = if account {
        account_claim(data, kind, &fact.stream)?
            .map(|(id, owner)| (id.to_owned(), owner.to_owned()))
    } else {
        let claim = listing_claim(data, kind)?;
        let listing = fact.stream.strip_prefix(LISTING_STREAM_PREFIX);
        refuse(claim.is_some() && listing.is_none_or(str::is_empty))?;
        claim.map(|claim| (claim.action_id, claim.account_id))
    };
    let Some((id, account)) = claim else {
        return Ok(None);
    };
    refuse(!owner(&account) || !(1..=MAX_SAFE_INTEGER).contains(&fact.version))?;
    Ok(Some(Action {
        id,
        owner: account,
        source: kind.to_owned(),
        stream: fact.stream.clone(),
        version: fact.version,
    }))
}
