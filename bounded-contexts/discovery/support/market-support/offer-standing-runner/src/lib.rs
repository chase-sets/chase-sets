//! The leased Discovery offer-standing replay pass: Marketplace availability
//! facts to buyer offer standing and its realtime offer patches. No bootstrap,
//! wake, readiness or recovery: the incumbent resets the group by truncating
//! its table, which this runner does not do.
pub const SUBSCRIPTION: &str = "discovery.offer-standing-projection";
pub const PROJECTION: &str = "discovery.offer-standing-projection";
pub const KEY: &str = "discovery.offer-standing-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:discovery.discovery.offer-standing-projection";
pub const EVENT_TYPES: [&str; 2] = [
    "marketplace.seller-listing-availability.offers-disabled",
    "marketplace.seller-listing-availability.offers-enabled",
];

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
