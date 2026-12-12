//! One regular leased category replay pass. No bootstrap, reset, wake or readiness.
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
mod pass;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// Classifies a statement the server confirmed it rejected (a SQLSTATE reply),
/// using the incumbent worker's retry set: only its enumerated transient codes
/// and connection messages retry; every other rejection quarantines the stream.
/// Transport, binding, lease and commit-acknowledgement failures never reach this.
#[cfg(any(feature = "native-postgres", test))]
pub(crate) fn rejection_kind(
    sqlstate: &str,
    message: &str,
) -> chase_sets_bounded_context_runtime::SubscriptionHandlerFailureKind {
    chase_sets_bounded_context_runtime::SubscriptionHandlerFailureEvidence {
        code: Some(sqlstate),
        diagnostic_message: Some(message),
        ..chase_sets_bounded_context_runtime::SubscriptionHandlerFailureEvidence::new(
            "category mutation rejected",
        )
    }
    .classify()
    .kind
}
