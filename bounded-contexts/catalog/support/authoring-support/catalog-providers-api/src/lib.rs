//! The routes of the Catalog that tell how its providers stand, for the platform API's native host. They
//! ask a provider where the TypeScript API asks it. README.md lists them and what they need.

pub mod agents;
mod batch;
mod batches;
mod confirm;
pub mod connections;
mod counts;
mod daily;
#[cfg(test)]
mod incumbent_tests;
mod ledger;
mod overview;
mod preflight;
mod queue;
mod refresh;
mod routes;
mod scopes;
mod scrydex;
mod tcgdex;
mod units;
mod usage;
mod workbench;

pub use routes::{CONTEXT, tells_connections};

/// As `PLATFORM_API_NATIVE_CONTEXTS` names these routes. They have no database of their own.
pub const NAME: &str = "catalog-providers";

/// The context they belong to, as events, databases and counters name it.
const CATALOG: &str = "catalog";
