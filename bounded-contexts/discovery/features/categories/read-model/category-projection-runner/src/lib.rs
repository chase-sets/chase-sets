//! The leased category replay pass and its leased reset-and-replay recovery.
//! No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.catalog-category-projection";
pub const PROJECTION: &str = "discovery-category-projection";
pub const KEY: &str = "discovery-category-projection:catalog:v2";
pub const LEASE: &str = "projection-group:discovery.discovery-category-projection";
pub const EVENT_TYPES: [&str; 11] = [
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
    "catalog.catalog-item.created",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.published",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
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
    source: "catalog",
    target: "discovery",
    version: 2,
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
    rejected: "category mutation rejected",
    interrupted: "category transaction interrupted",
};
