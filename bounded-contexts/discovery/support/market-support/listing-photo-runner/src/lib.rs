//! The leased Discovery listing-photo replay pass and its leased reset-and-replay
//! recovery: Marketplace photo facts to buyer listing and item invalidations.
//! No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.marketplace-listing-photos";
pub const PROJECTION: &str = "discovery-listing-photo-projection";
pub const KEY: &str = "discovery-listing-photo-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:discovery.discovery-listing-photo-projection";

/// The manifest's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [
    "marketplace.listing.photos-added",
    "marketplace.listing.photo-classified",
    "marketplace.listing.photo-replaced",
    "marketplace.listing.photo-removed",
    "marketplace.listing.photos-reordered",
];

/// Marketplace's `marketplace-listing-projection` at subscription version 2,
/// which applies these facts to the photos buyers read.
pub const MARKETPLACE_LISTING_PHOTOS_KEY: &str = "marketplace-listing-projection:marketplace:v2";
/// `LISTING_PHOTO_NOTIFICATION_WINDOW_MS`.
pub const WINDOW_MS: i64 = 5 * 60_000;
const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use chrono::DateTime;
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// Source Marketplace, target Discovery: version 1, 100-event checkpoints,
/// no cascades.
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
    rejected: "listing photo invalidation rejected",
    interrupted: "listing photo invalidation interrupted",
};

/// `isWithinNotificationWindow` at `now_ms` (milliseconds since the epoch):
/// an unreadable recorded time is old, as `NaN < window` is false.
pub fn within_window(recorded_at: &str, now_ms: i64) -> bool {
    DateTime::parse_from_rfc3339(recorded_at)
        .is_ok_and(|at| now_ms.saturating_sub(at.timestamp_millis()) < WINDOW_MS)
}

/// `extractIdFromStreamId(streamId, "marketplace.listing-")`; None where it throws.
pub fn listing_id(stream: &str) -> Option<&str> {
    stream.strip_prefix(LISTING_STREAM_PREFIX)
}

/// The `listing:` topic and, when the item page shows the Listing, the `item:` topic.
pub fn topics(listing: &str, catalog_item: &str, item_visible: bool) -> Vec<String> {
    let mut topics = vec![format!("listing:{listing}")];
    if item_visible {
        topics.push(format!("item:{catalog_item}"));
    }
    topics
}

/// `createDiscoveryListingPhotosPatch`, in its key order.
pub fn patch(topics: &[String], listing: &str, catalog_item: &str) -> Value {
    json!({
        "kind": "projection.patch",
        "context": "discovery",
        "projection": PROJECTION,
        "topics": topics,
        "changes": [{
            "op": "summary",
            "entity": "discovery.listingPhotos",
            "id": listing,
            "value": { "listing_id": listing, "catalog_catalog_item_id": catalog_item },
        }],
    })
}
