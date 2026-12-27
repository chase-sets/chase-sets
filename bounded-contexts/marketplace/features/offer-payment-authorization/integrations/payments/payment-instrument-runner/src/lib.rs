//! The leased passes of the two Marketplace groups that end a buyer's automatic
//! offer payments when the payment method they charge stops working, their
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. [`mirror`] keeps Marketplace's copy of the
//! payment methods Payments publishes and records each change of a buyer's copy.
//! [`check`] takes that record, and each authorization, and appends the fact
//! that marks an authorization's payment method unavailable. See the README for
//! what they do not cover.
use chase_sets_marketplace_offer_payment_authorization_runner::{AUTHORIZED, RESUMED};
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod check;
pub mod mirror;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PUBLISHED: &str = "payments.checkout-affordances-published";
/// What the mirror appends once a buyer's copy changed, for the check to read.
pub const MIRRORED: &str = "marketplace.buyer-payment-instrument.mirrored";
/// A buyer's own stream of those facts.
pub const MIRROR_STREAM: &str = "marketplace.buyer-payment-instrument-mirror-";
/// `authorizationStream`.
pub const AUTHORIZATION_STREAM: &str = "marketplace.offer-payment-authorization-";

pub const MIRROR_TYPES: [&str; 1] = [PUBLISHED];
/// In the manifest's order.
pub const CHECK_TYPES: [&str; 3] = [MIRRORED, AUTHORIZED, RESUMED];
/// The mirror's `ownedTables`. Its reset replays over them and truncates neither.
pub const MIRROR_TABLES: &[&str] = &[
    "marketplace_buyer_payment_instrument_snapshots",
    "marketplace_buyer_payment_instruments",
];
/// The check writes no table. The facts it appends are its whole output.
pub const CHECK_TABLES: &[&str] = &[];

pub const MIRROR_REPLAY: Replay = Replay {
    subscription: "marketplace.buyer-payment-instrument-projection",
    projection: "marketplace.buyer-payment-instrument-projection",
    source: "payments",
    target: "marketplace",
    version: 1,
    revision: 1,
    checkpoint: "marketplace.buyer-payment-instrument-projection:payments:v1",
    lease: "projection-group:marketplace.marketplace.buyer-payment-instrument-projection",
    event_types: &MIRROR_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace payment instrument mirror rejected",
    interrupted: "marketplace payment instrument mirror transaction interrupted",
};

pub const CHECK_REPLAY: Replay = Replay {
    subscription: "marketplace.offer-payment-authorization-reconcile",
    projection: "marketplace.offer-payment-authorization-reconcile",
    source: "marketplace",
    target: "marketplace",
    version: 1,
    revision: 1,
    checkpoint: "marketplace.offer-payment-authorization-reconcile:marketplace:v1",
    lease: "projection-group:marketplace.marketplace.offer-payment-authorization-reconcile",
    event_types: &CHECK_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace payment instrument check rejected",
    interrupted: "marketplace payment instrument check transaction interrupted",
};

/// The group a pass or command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Mirror,
    Check,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// An array or object where the incumbent binds a scalar. node-postgres
    /// sends a text of its own making for it, which this port does not build:
    /// the group stalls until an operator hands it back to the incumbent.
    Bind,
}

/// `buyerContext`: the account a fact is about. A null `buyerAccountId` counts
/// as none, and `accountId` then names the buyer.
pub fn buyer(row: &Fact) -> Result<&str, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    data.get("buyerAccountId")
        .filter(|named| !named.is_null())
        .or_else(|| data.get("accountId"))
        .and_then(Value::as_str)
        .filter(|account| !account.is_empty())
        .ok_or(Stop::Poison)
}
