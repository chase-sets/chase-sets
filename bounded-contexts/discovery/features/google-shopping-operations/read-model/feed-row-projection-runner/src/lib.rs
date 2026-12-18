//! The leased Google Shopping feed-row replay pass and its leased
//! reset-and-replay recovery. No bootstrap, wake or readiness.
pub use chase_sets_discovery_google_shopping_feed_row_projection::EVENT_TYPES;
pub const SUBSCRIPTION: &str = "discovery.catalog-google-shopping-feed-row-projection";
pub const PROJECTION: &str = "discovery-google-shopping-feed-row-projection";
pub const KEY: &str = "discovery-google-shopping-feed-row-projection:catalog:v2";
pub const LEASE: &str = "projection-group:discovery.discovery-google-shopping-feed-row-projection";

/// The runner's transport envelope, also planned by the read-only decode census.
pub mod envelope;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_discovery_google_shopping_feed_row_projection::apply::BUDGET;
use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// The incumbent declares no batch or cascade sizes, so it checkpoints every
/// 100 events and refreshes every listing of an item in one handler call. This
/// runner refreshes at most one 500-listing budget per transaction and pass
/// instead (see the README's handback section).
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
    cascades: Cascades::Bounded {
        budget: NonZeroU32::new(BUDGET as u32).unwrap(),
    },
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "feed row mutation rejected",
    interrupted: "feed row transaction interrupted",
};
