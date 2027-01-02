//! The leased Checkout catalog mirror replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake or readiness.
//! Each stored Catalog fact becomes the statements of the incumbent
//! `buildCheckoutCatalogProjectionHandlers`, the shared
//! `buildCatalogMirrorProjectionHandlers` with Checkout's options, planned by
//! the shared `chase-sets-catalog-mirror` crate. See the README for what it
//! does not cover.
use chase_sets_catalog_mirror::{
    BLUEPRINT_ASSIGNED_EVENT, BLUEPRINT_CREATED_EVENT, BLUEPRINT_PUBLISHED_EVENT,
    BLUEPRINT_REVISED_EVENT, DIMENSION_CREATED_EVENT, DIMENSION_REVISED_EVENT,
    DIMENSIONS_SET_EVENT, ITEM_ARCHIVED_EVENT, ITEM_CREATED_EVENT, ITEM_PUBLISHED_EVENT,
    ITEM_RETIRED_EVENT, METADATA_REVISED_EVENT, OPTION_ADDED_EVENT, OPTION_REVISED_EVENT,
    RESOLUTION_RULES_SET_EVENT,
};
pub use chase_sets_catalog_mirror::{Op, Refusal, Spec, statements};
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "checkout.catalog-item-projection";
pub const PROJECTION: &str = "checkout-catalog-item-projection";
pub const CHECKPOINT: &str = "checkout-catalog-item-projection:catalog:v1";
pub const LEASE: &str = "projection-group:checkout.checkout-catalog-item-projection";

/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 15] = [
    ITEM_CREATED_EVENT,
    BLUEPRINT_ASSIGNED_EVENT,
    METADATA_REVISED_EVENT,
    ITEM_PUBLISHED_EVENT,
    ITEM_RETIRED_EVENT,
    ITEM_ARCHIVED_EVENT,
    BLUEPRINT_CREATED_EVENT,
    BLUEPRINT_REVISED_EVENT,
    DIMENSIONS_SET_EVENT,
    RESOLUTION_RULES_SET_EVENT,
    BLUEPRINT_PUBLISHED_EVENT,
    DIMENSION_CREATED_EVENT,
    DIMENSION_REVISED_EVENT,
    OPTION_ADDED_EVENT,
    OPTION_REVISED_EVENT,
];
/// The group's `ownedTables`. Its reset is replay-only, so no table is cleared.
pub const OWNED_TABLES: &[&str] = &[
    "checkout_catalog_items",
    "checkout_catalog_blueprints",
    "checkout_catalog_dimensions",
    "checkout_catalog_dimension_options",
];

/// Checkout's mirror options: `tablePrefix: "checkout_catalog"` and the
/// `metadataRevised` handler; every other option is its default.
pub const MIRROR: Spec = Spec {
    statements: statements!(
        "checkout_catalog_items",
        "checkout_catalog_blueprints",
        "checkout_catalog_dimensions",
        "checkout_catalog_dimension_options",
    ),
    published: "active",
    retired: "archived",
    archived: "archived",
    refresh_on_publish: false,
    draft_status: true,
    metadata_revised: true,
    display_identity: false,
};

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "checkout",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    // The incumbent's: one fact about an option rewrites every card of a blueprint at once.
    statement_seconds: NonZeroU32::new(30).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    // Two such statements fit, one for each of an option's larger blueprints.
    pass_timeout: Duration::from_secs(60),
    rejected: "catalog mirror mutation rejected",
    interrupted: "catalog mirror transaction interrupted",
};

/// The incumbent handler's steps for the stored fact, in order. A type
/// outside the subscription plans none.
pub fn plan(row: &Fact) -> Result<Vec<Op>, Refusal> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(Vec::new());
    }
    let Value::Object(data) = &row.payload else {
        return Err(Refusal::Data);
    };
    MIRROR
        .plan(&row.kind, &row.stream, data, &row.recorded_at)
        .expect("every subscribed type has a handler")
}
