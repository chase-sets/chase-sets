//! The routes of the Catalog that decide what a promotion decides, for the platform API's native
//! host. They need the rules of the lane that promotes, which itself needs the crate of the other
//! routes. README.md lists them and the database access they need.

mod detach;
#[cfg(test)]
mod incumbent_tests;
mod routes;
mod store;

pub use routes::CONTEXT;

/// As `PLATFORM_API_NATIVE_CONTEXTS` names these routes. They have no database of their own.
pub const NAME: &str = "catalog-promotions";

/// The context they belong to, as events, databases and counters name it.
const CATALOG: &str = "catalog";
