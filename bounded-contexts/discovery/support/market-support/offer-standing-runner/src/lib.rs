//! The leased Discovery offer-standing replay pass: Marketplace availability
//! facts to buyer offer standing and its realtime offer patches, its
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.offer-standing-projection";
pub const PROJECTION: &str = "discovery.offer-standing-projection";
pub const KEY: &str = "discovery.offer-standing-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:discovery.discovery.offer-standing-projection";
pub const EVENT_TYPES: [&str; 2] = [
    "marketplace.seller-listing-availability.offers-disabled",
    "marketplace.seller-listing-availability.offers-enabled",
];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["discovery_buyer_offer_standing"];
pub const TRUNCATE: &str = "TRUNCATE TABLE discovery_buyer_offer_standing";

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "discovery",
    version: 1,
    revision: 1,
    checkpoint: KEY,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "offer standing mutation rejected",
    interrupted: "offer standing transaction interrupted",
};
