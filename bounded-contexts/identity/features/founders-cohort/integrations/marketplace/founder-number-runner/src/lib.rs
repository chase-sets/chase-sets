//! The leased pass of Identity's founder claim reaction, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. A founder's first listing or offer claims the next founder
//! number and gives the account its founding badge: the account's stream and the
//! cohort's are read, folded and decided as the incumbent's `claimFounderNumber`
//! does, and what it decides is appended together. See the README for what it
//! does not cover.
use chase_sets_identity_account_state::{Account, FOUNDING, Refused, Status, fold};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.founder-claim-reaction";
pub const PROJECTION: &str = "identity-founder-claim-reaction";
pub const CHECKPOINT: &str = "identity-founder-claim-reaction:marketplace:v1";
pub const LEASE: &str = "projection-group:identity.identity-founder-claim-reaction";
pub const LISTED: &str = "marketplace.listing.created";
pub const OFFERED: &str = "marketplace.offer.submitted";
pub const EVENT_TYPES: [&str; 2] = [LISTED, OFFERED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const CLAIMED: &str = "identity.founders-cohort.founder-number-claimed";
pub const ASSIGNED: &str = "identity.account.badge-assigned";
/// The one stream every claim is on.
pub const COHORT: &str = "identity.founders-cohort-global";
/// `FOUNDERS_COHORT_CAP`.
const CAP: usize = 500;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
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
    rejected: "identity founder claim reaction rejected",
    interrupted: "identity founder claim reaction transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// A stored value this port does not evaluate. The group stalls.
    Unported,
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        match refused {
            Refused::Throws => Self::Poison,
            Refused::Unported => Self::Unported,
        }
    }
}

fn refuse(refused: bool) -> Result<(), Stop> {
    if refused { Err(Stop::Poison) } else { Ok(()) }
}

/// The claim a listing or an offer makes for the account behind it.
#[derive(Clone, Debug, PartialEq)]
pub struct Command<'a> {
    pub account: &'a str,
    act: &'static str,
    /// The act's id as stored, `None` where it is undefined.
    id: Option<&'a Value>,
    at: &'a str,
}

/// The incumbent handler's command for a stored fact, `None` for another type
/// and for an account id that names no stream.
pub fn command(row: &Fact) -> Result<Option<Command<'_>>, Stop> {
    let (account, act, id) = match row.kind.as_str() {
        LISTED => ("accountId", "listing-created", "listingId"),
        OFFERED => ("buyerAccountId", "offer-submitted", "offerId"),
        _ => return Ok(None),
    };
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let account = match data.get(account) {
        Some(Value::String(account)) => account,
        // A template renders a list as its own members.
        Some(Value::Array(_)) => return Err(Stop::Unported),
        _ => return Ok(None),
    };
    Ok(Some(Command {
        account,
        act,
        id: data.get(id),
        at: &row.occurred_at,
    }))
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(_) => true,
    }
}

/// The events a claim appends, each to its own stream: the number first.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub claimed: Option<Value>,
    pub assigned: Option<Value>,
}

impl Command<'_> {
    pub fn stream(&self) -> String {
        format!("identity.account-{}", self.account)
    }

    /// `eligibilityScopeKeys` of the account, `None` for an id the incumbent
    /// does not fence.
    pub fn scope(&self, tenant: &str) -> Option<Value> {
        self.account
            .starts_with("acc_")
            .then(|| json!(["identity", tenant, "account", self.account]))
    }

    /// The account, if it exists and its founders window has opened. Nobody
    /// else claims.
    pub fn founder<'a>(&self, history: &'a [Fact]) -> Result<Option<Account<'a>>, Stop> {
        let account = fold(
            history
                .iter()
                .map(|event| (event.kind.as_str(), &event.payload)),
        )?;
        Ok((truthy(account.id) && account.founders_window).then_some(account))
    }

    /// `decideFoundersCohort` over the cohort's whole stream, then the account's
    /// `AssignAccountBadge`. `None` once every number is taken.
    pub fn decide(&self, account: &Account<'_>, cohort: &[Fact]) -> Result<Option<Decision>, Stop> {
        // The incumbent's fold takes every event of the stream for a claim.
        let held = cohort
            .iter()
            .map(|event| &event.payload)
            .find(|claim| claim["accountId"] == self.account);
        let (number, claimed) = match held {
            Some(claim) => (claim.get("founderNumber").cloned(), None),
            None if cohort.len() >= CAP => return Ok(None),
            None => {
                let id = js::trim(self.id.and_then(Value::as_str).ok_or(Stop::Poison)?);
                refuse(id.is_empty())?;
                let number = json!(cohort.len() + 1);
                let claimed = json!({
                    "accountId": self.account,
                    "founderNumber": number,
                    "qualifyingActType": self.act,
                    "qualifyingActId": id,
                    "claimedAt": self.at,
                });
                (Some(number), Some(claimed))
            }
        };
        refuse(account.status == Status::Closed)?;
        let number = number
            .filter(|number| {
                number
                    .as_f64()
                    .is_some_and(|number| number.fract() == 0.0 && number > 0.0)
            })
            .ok_or(Stop::Poison)?;
        Ok(Some(Decision {
            claimed,
            assigned: (!account.founding)
                .then(|| json!({ "badgeKey": FOUNDING, "founderNumber": number })),
        }))
    }
}
