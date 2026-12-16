//! The leased Discovery product-alert page replay pass and its leased
//! reset-and-replay recovery. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.product-alert-page-projection";
pub const PROJECTION: &str = "discovery-product-alert-page-projection";
pub const KEY: &str = "discovery-product-alert-page-projection:discovery:v1";
pub const LEASE: &str = "projection-group:discovery.discovery-product-alert-page-projection";
pub const STREAM_PREFIX: &str = "discovery.product-alert-";
pub const CREATED: &str = "discovery.product-alert.created";
pub const PAUSED: &str = "discovery.product-alert.paused";
pub const RESUMED: &str = "discovery.product-alert.resumed";
pub const DELETED: &str = "discovery.product-alert.deleted";
pub const EVENT_TYPES: [&str; 4] = [CREATED, PAUSED, RESUMED, DELETED];

mod plan;
pub use plan::{Bind, Refusal, Statement, plan};
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// Source and target are Discovery itself: version 1, 100-event checkpoints,
/// no cascades.
pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "discovery",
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
    rejected: "product alert page mutation rejected",
    interrupted: "product alert page transaction interrupted",
};
