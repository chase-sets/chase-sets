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
