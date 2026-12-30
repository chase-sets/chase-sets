//! The leased Settlement wallet funding source pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, readiness or serving change.
//! Each fact Payments reports of money an account adds by card becomes the
//! incumbent's command on that account's wallet, or is kept to be applied later,
//! as `buildSettlementWalletFundingSourceHandlers` does. See the README for what it
//! does not cover.
use chase_sets_payments_wallet_funding_runner as payments;
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use chase_sets_settlement_fulfillment_source_runner::wallet::{
    self,
    funding::{Funding, Lost},
    refund::{Failure, Refund, Report},
};
pub use payments::{CAPTURED, DISPUTE_RECORDED, REFUND_FAILED, REFUNDED};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.wallet-funding-source-projection";
pub const PROJECTION: &str = "settlement-wallet-funding-source-projection";
pub const CHECKPOINT: &str = "settlement-wallet-funding-source-projection:payments:v1";
pub const LEASE: &str = "projection-group:settlement.settlement-wallet-funding-source-projection";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [CAPTURED, REFUNDED, REFUND_FAILED, DISPUTE_RECORDED];
/// The group owns no table: a replay drops neither a wallet nor a kept fact.
pub const OWNED_TABLES: &[&str] = &[];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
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
    rejected: "settlement wallet funding source rejected",
    interrupted: "settlement wallet funding source transaction interrupted",
};

/// `KEPT_FACT_HOLD_REASON`.
pub const UNRESERVED: &str = "refund-without-reservation";
/// `REFUND_FAILURE_CONTRADICTED_HOLD_REASON`: it holds only the fact itself.
pub const CONTRADICTED: &str = "refund-failure-contradicted";
/// `KEPT_FACT_OPERATOR_HOLD_REASON`.
pub const SET_ASIDE: &str = "set-aside-by-operator";
/// `KEPT_FACT_APPLIED_AFTER_SET_ASIDE_REASON`.
pub const APPLIED_AFTER: &str = "Applied by a pass that had begun before the fact was set aside. Nothing is left to settle by hand for it.";
/// `KEPT_FACT_APPLYING_SECONDS`.
pub const APPLYING_SECONDS: &str = "120";
/// `KEPT_FACT_FIRST_RETRY_SECONDS`.
pub const FIRST_RETRY_SECONDS: &str = "60";
/// `KEPT_FACT_LONGEST_RETRY_SECONDS`.
pub const LONGEST_RETRY_SECONDS: &str = "3600";
/// `KEPT_ACCOUNTS_PER_ARRIVAL`.
pub const ACCOUNTS_PER_ARRIVAL: &str = "25";

// Why a kept fact could not be applied, which an operator reads beside it.
/// Payments said that the refund was paid after all, and nobody has checked it yet.
pub const UNCHECKED: &str =
    "A failed refund is not returned to the balance while a report that it was paid is unchecked.";
/// The wallet's history, or the funding's, is one its aggregate refuses. The
/// incumbent records its aggregate's own words.
pub const UNREADABLE: &str = "The wallet or the funding has a history that cannot be read.";
/// Payments could not be asked, so nobody knows whether a report stands against the
/// failure. The incumbent says so when it has no way to ask, and else records what the
/// read failed with.
pub const UNASKED: &str =
    "A failed refund is not returned to the balance while Payments cannot be asked.";
/// The scheduled pass could not settle the account at all. The incumbent records what its
/// try failed with.
pub const UNSETTLED: &str = "The kept facts of this account could not be settled, because a stored record or the database refused it.";
/// The fact was held and returned again between two statements, twice.
pub const MOVING: &str = "A kept wallet funding fact changed while it was being read.";

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object, or a member is not in the one form
    /// Payments writes it. The group stalls rather than decide it differently.
    Data,
    /// The incumbent throws.
    Poison,
}

/// A fact of Payments that moves money added by card, with all it takes to apply
/// it later (`WalletFundingFact`).
#[derive(Clone, Debug, PartialEq)]
pub struct Reported {
    pub event: String,
    pub kind: String,
    pub account: String,
    pub funding: String,
    pub data: Map<String, Value>,
}

/// What the wallet is asked to do for a fact, in US dollars.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Command<'a> {
    Credit(Funding<'a>),
    Commit(Report<'a>),
    Return(Report<'a>, Failure<'a>),
    Lose(Lost<'a>),
}

impl Reported {
    /// The fact an event is, or `None` for one the incumbent passes over: another
    /// type, and a dispute that is open or won.
    pub fn arriving(row: &Fact) -> Result<Option<Self>, Stop> {
        if !EVENT_TYPES.contains(&row.kind.as_str()) {
            return Ok(None);
        }
        let data = row.payload.as_object().ok_or(Stop::Data)?;
        if row.kind == DISPUTE_RECORDED && data.get("lifecycle") != Some(&json!("lost")) {
            return Ok(None);
        }
        Ok(Some(Self {
            event: row.id.clone(),
            kind: row.kind.clone(),
            account: name(data, "accountId")?.into(),
            funding: name(data, "fundingId")?.into(),
            data: data.clone(),
        }))
    }

    /// A kept row's `fact`, and the context it was kept with.
    pub fn kept(fact: &Value) -> Result<(Self, &Value), Stop> {
        let fact = fact.as_object().ok_or(Stop::Data)?;
        let text = |name: &str| {
            let text = fact.get(name).and_then(Value::as_str);
            text.map(str::to_owned).ok_or(Stop::Data)
        };
        let data = fact.get("data").and_then(Value::as_object);
        let kept = Self {
            event: text("eventId")?,
            kind: text("eventType")?,
            account: text("accountId")?,
            funding: text("fundingId")?,
            data: data.cloned().ok_or(Stop::Data)?,
        };
        Ok((kept, fact.get("context").ok_or(Stop::Data)?))
    }

    /// When it happened, which opens a wallet nobody has opened.
    pub fn at(&self) -> Option<&Value> {
        self.data.get("occurredAt")
    }

    /// The refund whose failure it reports.
    pub fn failed_refund(&self) -> Result<Option<&str>, Stop> {
        if self.kind == REFUND_FAILED {
            name(&self.data, "refundId").map(Some)
        } else {
            Ok(None)
        }
    }

    /// The wallet's command for it (`applyWalletFundingFact`). Payments writes every
    /// member in one form, and another one stalls the group.
    pub fn command(&self) -> Result<Command<'_>, Stop> {
        let data = &self.data;
        // The wallet and the fact are of the same account and funding.
        if name(data, "accountId")? != self.account || name(data, "fundingId")? != self.funding {
            return Err(Stop::Data);
        }
        if data.get("currencyCode") != Some(&json!("usd")) {
            return Err(Stop::Data);
        }
        let at = self.at().and_then(Value::as_str).ok_or(Stop::Data)?;
        if !matches!(time::parse(at), Parsed::Ms(_)) {
            return Err(Stop::Data);
        }
        let paid = |name| cents(data, name).and_then(above_zero);
        let report = || {
            Ok(Report {
                refund: Refund {
                    funding: &self.funding,
                    refund: name(data, "refundId")?,
                    cents: paid("refundAmount")?,
                },
                reservation: name(data, "reservationId")?,
                reference: name(data, "processorRefundReference")?,
                fact: name(data, "factId")?,
            })
        };
        Ok(match self.kind.as_str() {
            CAPTURED => Command::Credit(Funding {
                id: &self.funding,
                requested: paid("requestedAmount")?,
                fee: cents(data, "feeAmount")?,
                gross: paid("grossAmount")?,
            }),
            REFUNDED => Command::Commit(report()?),
            REFUND_FAILED => {
                let failure = Failure {
                    reason: said(data, "failureReason")?,
                    transaction: said(data, "failureBalanceTransactionReference")?,
                };
                Command::Return(report()?, failure)
            }
            DISPUTE_RECORDED => Command::Lose(Lost {
                id: name(data, "disputeId")?,
                funding: &self.funding,
                cents: cents(data, "disputeAmount")?,
                fee: cents(data, "disputeFeeAmount")?,
            }),
            _ => return Err(Stop::Data),
        })
    }
}

impl Command<'_> {
    /// What the incumbent says when the wallet refuses this command. In a wallet that
    /// can be read, each command has one way to be refused.
    pub fn refused(&self) -> &'static str {
        match self {
            Self::Credit(_) => {
                "Added funds have already been credited for a different amount; operator review required."
            }
            Self::Commit(_) => {
                "Added funds cannot cover their reserved refund; operator review required."
            }
            Self::Return(..) => {
                "Added funds do not show this refund as paid; operator review required."
            }
            Self::Lose(_) => {
                "This card dispute has already been recorded with different amounts; operator review required."
            }
        }
    }
}

/// `refundSettlementHold`: what stands against returning a failed refund's money.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    /// Payments also has it on record that the refund was paid.
    Contradicted,
    /// It was told so, and has not asked the processor yet.
    Unverified,
}

/// The funding's stream in Payments.
pub fn funding_stream(funding: &str) -> String {
    format!("{}{funding}", payments::FUNDING_STREAM)
}

/// `refundSettlementHold` of a funding's whole history.
pub fn standing(history: &[Fact], refund: &str) -> Result<Option<Standing>, Stop> {
    let mut state = payments::initial_state();
    for event in history {
        let data = event.payload.as_object().ok_or(Stop::Data)?;
        state = payments::evolve(state, &event.kind, data).map_err(|stop| match stop {
            payments::Stop::Poison => Stop::Poison,
            _ => Stop::Data,
        })?;
    }
    let attention = state.get("refundAttention").and_then(Value::as_array);
    let contradicts = |entry: &Value| {
        entry["reason"] == "refund_terminal_outcome_conflict"
            && entry["observation"]["refundId"] == refund
    };
    if attention.is_some_and(|entries| entries.iter().any(contradicts)) {
        return Ok(Some(Standing::Contradicted));
    }
    let own = state.get("refunds").and_then(|refunds| refunds.get(refund));
    let unchecked = own.and_then(|own| own.get("unverifiedSuccess"));
    Ok(unchecked
        .filter(|success| !success.is_null())
        .map(|_| Standing::Unverified))
}

/// A member that names something: text with nothing around it.
fn name<'a>(data: &'a Map<String, Value>, name: &str) -> Result<&'a str, Stop> {
    let text = data.get(name).and_then(Value::as_str);
    text.filter(|text| !text.is_empty() && js::trim(text) == *text)
        .ok_or(Stop::Data)
}

/// A member that is text or null.
fn said<'a>(data: &'a Map<String, Value>, name: &str) -> Result<Option<&'a str>, Stop> {
    match data.get(name) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        _ => Err(Stop::Data),
    }
}

/// An amount in the one form Payments writes.
fn cents(data: &Map<String, Value>, member: &str) -> Result<i64, Stop> {
    let text = name(data, member)?;
    let cents = wallet::signed_cents(text).ok_or(Stop::Data)?;
    match wallet::amount(cents) {
        Ok(written) if written == text => Ok(cents),
        _ => Err(Stop::Data),
    }
}

fn above_zero(cents: i64) -> Result<i64, Stop> {
    if cents > 0 {
        Ok(cents)
    } else {
        Err(Stop::Data)
    }
}
