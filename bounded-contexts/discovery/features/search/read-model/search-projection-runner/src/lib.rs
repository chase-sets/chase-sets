//! One regular leased search replay pass. No bootstrap, reset, wake or readiness.
pub const SUBSCRIPTION: &str = "discovery.catalog-search-projection";
pub const PROJECTION: &str = "discovery-search-item-projection";
pub const KEY: &str = "discovery-search-item-projection:catalog:v9";
pub const LEASE: &str = "projection-group:discovery.discovery-search-item-projection";
pub const EVENT_TYPES: [&str; 38] = [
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
    "catalog.catalog-item.aliases-resolved",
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
    "catalog.field.created",
    "catalog.field.configured",
    "catalog.reference-record.created",
    "catalog.reference-record.revised",
    "catalog.reference-record.published",
    "catalog.reference-record.deprecated",
    "catalog.reference-record.archived",
    "catalog.dimension.created",
    "catalog.dimension.revised",
    "catalog.dimension.option-added",
    "catalog.dimension.option-revised",
    "catalog.dimension.options-reordered",
    "catalog.product-contents.resolved",
];

#[cfg(any(feature = "native-postgres", test))]
mod envelope;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_discovery_search_projection::apply::BUDGET;
use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "discovery",
    version: 9,
    revision: 2,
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
    rejected: "search mutation rejected",
    interrupted: "search transaction interrupted",
};
