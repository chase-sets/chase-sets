//! The leased Discovery product-alert notification replay pass and its leased
//! reset-and-replay recovery. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.marketplace-product-alert-notifications";
pub const PROJECTION: &str = "discovery-product-alert-notification-projection";
pub const KEY: &str = "discovery-product-alert-notification-projection:marketplace:v2";
pub const LEASE: &str =
    "projection-group:discovery.discovery-product-alert-notification-projection";

pub const OFFERS_DISABLED: &str = "marketplace.seller-listing-availability.offers-disabled";
pub const OFFERS_ENABLED: &str = "marketplace.seller-listing-availability.offers-enabled";
pub const LISTING_CREATED: &str = "marketplace.listing.created";
pub const LISTING_PRICE_UPDATED: &str = "marketplace.listing.price-updated";
pub const LISTING_QUANTITY_CAP_UPDATED: &str = "marketplace.listing.quantity-cap-updated";
pub const LISTING_PUBLISHED: &str = "marketplace.listing.published";
pub const LISTING_PAUSED: &str = "marketplace.listing.paused";
pub const LISTING_AUTO_UNLISTED: &str = "marketplace.listing.auto-unlisted";
pub const LISTING_OPERATOR_UNLISTED: &str = "marketplace.listing.operator-unlisted";
pub const LISTING_WITHDRAWN: &str = "marketplace.listing.withdrawn";
pub const OFFER_SUBMITTED: &str = "marketplace.offer.submitted";
pub const OFFER_PRICE_UPDATED: &str = "marketplace.offer.price-updated";
pub const OFFER_PAUSED: &str = "marketplace.offer.paused";
pub const OFFER_RESUMED: &str = "marketplace.offer.resumed";
pub const OFFER_WITHDRAWN: &str = "marketplace.offer.withdrawn";
pub const OFFER_ACCEPTED: &str = "marketplace.offer.accepted";

/// The manifest's order, which the event page binds.
pub const EVENT_TYPES: [&str; 16] = [
    OFFERS_DISABLED,
    OFFERS_ENABLED,
    LISTING_CREATED,
    LISTING_PRICE_UPDATED,
    LISTING_QUANTITY_CAP_UPDATED,
    LISTING_PUBLISHED,
    LISTING_PAUSED,
    LISTING_AUTO_UNLISTED,
    LISTING_OPERATOR_UNLISTED,
    LISTING_WITHDRAWN,
    OFFER_SUBMITTED,
    OFFER_PRICE_UPDATED,
    OFFER_PAUSED,
    OFFER_RESUMED,
    OFFER_WITHDRAWN,
    OFFER_ACCEPTED,
];

mod plan;
pub use plan::{
    Activity, Candidate, Change, Insert, Message, Plan, Refusal, Side, format_money, message, plan,
    should_notify,
};
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// Source Marketplace, target Discovery: version 2, 100-event checkpoints,
/// no cascades.
pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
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
    rejected: "product alert notification mutation rejected",
    interrupted: "product alert notification transaction interrupted",
};
