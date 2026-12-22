//! The leased Discovery market projection: Identity, Catalog, Inventory,
//! Checkout, Marketplace and Ordering facts into Discovery's market tables,
//! every subscription under the group's one lease, in manifest order, with the
//! group's replay-only reset-and-replay recovery and the operator's
//! blocked-stream retry of any member. No bootstrap, wake or readiness.
pub const PROJECTION: &str = "discovery-market-projection";
pub const LEASE: &str = "projection-group:discovery.discovery-market-projection";
/// context.json `projectionGroups[].projectionRevision`.
pub const REVISION: u32 = 2;

pub const IDENTITY_EVENT_TYPES: [&str; 7] = [
    "identity.account.created",
    "identity.account.profile-updated",
    "identity.account.suspended",
    "identity.account.reactivated",
    "identity.account.closed",
    "identity.account.badge-assigned",
    "identity.account.badge-removed",
];
pub const CATALOG_EVENT_TYPES: [&str; 3] = [
    "catalog.catalog-item.product-measures-resolved",
    "catalog.catalog-item.product-measures-publication-part-recorded",
    "catalog.catalog-item.product-measures-publication-completed",
];
pub const INVENTORY_EVENT_TYPES: [&str; 10] = [
    "inventory.storage-location.created",
    "inventory.storage-location.updated",
    "inventory.storage-location.archived",
    "inventory.item.created",
    "inventory.item.adjusted",
    "inventory.hold.placed",
    "inventory.hold.converted",
    "inventory.hold.extended",
    "inventory.hold.released",
    "inventory.hold.expired",
];
pub const CHECKOUT_EVENT_TYPES: [&str; 4] = [
    "checkout.sell-list.line-added",
    "checkout.sell-list.line-quantity-set",
    "checkout.sell-list.line-removed",
    "checkout.sell-list.checkout-confirmed",
];
pub const MARKETPLACE_EVENT_TYPES: [&str; 31] = [
    "marketplace.listing.created",
    "marketplace.listing.price-updated",
    "marketplace.listing.quantity-cap-updated",
    "marketplace.listing.purchase-limits-updated",
    "marketplace.listing.certification-number-set",
    "marketplace.listing.published",
    "marketplace.listing.paused",
    "marketplace.listing.auto-unlisted",
    "marketplace.listing.operator-unlisted",
    "marketplace.listing.withdrawn",
    "marketplace.seller-listing-availability.disabled",
    "marketplace.seller-listing-availability.enabled",
    "marketplace.offer.submitted",
    "marketplace.offer.price-updated",
    "marketplace.offer.paused",
    "marketplace.offer.resumed",
    "marketplace.offer.withdrawn",
    "marketplace.offer.accepted",
    "marketplace.review.submitted",
    "marketplace.review.updated",
    "marketplace.review.withdrawn",
    "marketplace.review.revealed",
    "marketplace.review.feedback-redacted",
    "marketplace.review.reply-submitted",
    "marketplace.review.reply-withdrawn",
    "marketplace.review-scoring.disposition-projected.v1",
    "marketplace.review-hold.placed",
    "marketplace.review-hold.extended",
    "marketplace.review-hold.reduced",
    "marketplace.review-hold.released",
    "marketplace.review-hold.terminal-recorded",
];
pub const ORDERING_EVENT_TYPES: [&str; 2] = [
    "ordering.seller-capacity.reached",
    "ordering.seller-capacity.cleared",
];

/// The subscriptions' manifest orders, which are also the group's member order.
pub const IDENTITY_ORDER: u32 = 20;
pub const CATALOG_ORDER: u32 = 21;
pub const INVENTORY_ORDER: u32 = 22;
pub const CHECKOUT_ORDER: u32 = 23;
pub const MARKETPLACE_ORDER: u32 = 30;
pub const ORDERING_ORDER: u32 = 31;

pub mod decode;
pub mod listing_json;
pub use chase_sets_projection_runner::measures;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub use chase_sets_review_scoring_facts as scoring;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

const fn replay(
    subscription: &'static str,
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection: PROJECTION,
        source,
        target: "discovery",
        version,
        revision: REVISION,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        // The incumbent's fan-outs (seller and account reconciliations) are
        // unbounded in one handler call; none goes through a cascade site.
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "market mutation rejected",
        interrupted: "market transaction interrupted",
    }
}

pub const IDENTITY: Replay = replay(
    "discovery.identity-market-projection",
    "identity",
    2,
    "discovery-market-projection:identity:v2",
    &IDENTITY_EVENT_TYPES,
);
pub const CATALOG: Replay = replay(
    "discovery.catalog-market-projection",
    "catalog",
    2,
    "discovery-market-projection:catalog:v2",
    &CATALOG_EVENT_TYPES,
);
pub const INVENTORY: Replay = replay(
    "discovery.inventory-market-projection",
    "inventory",
    1,
    "discovery-market-projection:inventory:v1",
    &INVENTORY_EVENT_TYPES,
);
pub const CHECKOUT: Replay = replay(
    "discovery.checkout-market-projection",
    "checkout",
    1,
    "discovery-market-projection:checkout:v1",
    &CHECKOUT_EVENT_TYPES,
);
pub const MARKETPLACE: Replay = replay(
    "discovery.marketplace-market-projection",
    "marketplace",
    3,
    "discovery-market-projection:marketplace:v3",
    &MARKETPLACE_EVENT_TYPES,
);
pub const ORDERING: Replay = replay(
    "discovery.ordering-market-projection",
    "ordering",
    1,
    "discovery-market-projection:ordering:v1",
    &ORDERING_EVENT_TYPES,
);
