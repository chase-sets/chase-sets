//! The leased Saved List picker replay pass and its leased reset-and-replay
//! recovery. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.collections-saved-list-picker-projection";
pub const PROJECTION: &str = "discovery-saved-list-picker-projection";
pub const KEY: &str = "discovery-saved-list-picker-projection:collections:v1";
pub const LEASE: &str = "projection-group:discovery.discovery-saved-list-picker-projection";
pub const EVENT_TYPES: [&str; 9] = [
    "collections.saved-list.created",
    "collections.saved-list.details-changed",
    "collections.saved-list.archived",
    "collections.saved-list.visibility-changed",
    "collections.saved-list.cover-changed",
    "collections.saved-list.line-added",
    "collections.saved-list.line-changed",
    "collections.saved-list.line-removed",
    "collections.saved-list.line-reordered",
];

#[cfg(any(feature = "native-postgres", test))]
mod envelope;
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
    source: "collections",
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
    rejected: "saved list picker mutation rejected",
    interrupted: "saved list picker transaction interrupted",
};
