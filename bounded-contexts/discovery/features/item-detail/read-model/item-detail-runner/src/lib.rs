//! The leased Discovery item-detail replay pass and its leased reset-and-replay
//! recovery. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.catalog-detail-projection";
pub const PROJECTION: &str = "discovery-item-detail-projection";
pub const KEY: &str = "discovery-item-detail-projection:catalog:v3";
pub const LEASE: &str = "projection-group:discovery.discovery-item-detail-projection";
/// The incumbent subscribes to the category lifecycle facts but has no
/// handler for them (see `UNHANDLED`).
pub const EVENT_TYPES: [&str; 39] = [
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
    "catalog.catalog-item.created",
    "catalog.catalog-item.blueprint-assigned",
    "catalog.catalog-item.field-value-set",
    "catalog.catalog-item.field-value-cleared",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.published",
    "catalog.catalog-item.metadata-revised",
    "catalog.catalog-item.display-identity-resolved",
    "catalog.catalog-item.tags-set",
    "catalog.catalog-item.image-urls-set",
    "catalog.catalog-item.product-asset-sets-set",
    "catalog.catalog-item.image-fallback-set",
    "catalog.catalog-item.image-fallback-cleared",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
    "catalog.blueprint.created",
    "catalog.blueprint.revised",
    "catalog.blueprint.dimensions-set",
    "catalog.blueprint.product-resolution-rules-set",
    "catalog.blueprint.published",
    "catalog.field.created",
    "catalog.field.configured",
    "catalog.reference-record.created",
    "catalog.reference-record.revised",
    "catalog.reference-record.published",
    "catalog.reference-record.deprecated",
    "catalog.reference-record.archived",
    "catalog.product-contents.resolved",
    "catalog.dimension.created",
    "catalog.dimension.revised",
    "catalog.dimension.option-added",
    "catalog.dimension.option-revised",
    "catalog.dimension.options-reordered",
];
/// The subscribed category lifecycle facts with no incumbent handler: the
/// incumbent reads past them without a claim, and so does this runner.
pub const UNHANDLED: [&str; 3] = [
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
];
/// The manifest's `projectionCascadeChunkSize`: fan-out items one pass refreshes.
pub const BUDGET: u32 = 500;

mod plan;
mod sql;
pub use plan::{Bind, Plan, Redirect, Refresh, Refusal, Statement, js_cmp, plan};
#[cfg(feature = "native-postgres")]
mod page;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

/// Catalog into Discovery: version 3, 100-event checkpoints and bounded
/// cascades, with the deadlines the native search group uses.
pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "discovery",
    version: 3,
    revision: 1,
    checkpoint: KEY,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Bounded {
        budget: NonZeroU32::new(BUDGET).unwrap(),
    },
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "item detail mutation rejected",
    interrupted: "item detail transaction interrupted",
};
