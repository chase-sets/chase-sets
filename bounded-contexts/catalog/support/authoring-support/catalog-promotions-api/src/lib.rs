//! The routes of the Catalog that decide what a promotion decides, and those that tell what may run and
//! what a provider's kept lists have, for the platform API's native host. They need the rules of the lane
//! that promotes, which itself needs the crate of the other routes. README.md lists them and the database
//! access they need.

mod activation;
mod admission;
mod detach;
mod evidence;
#[cfg(test)]
mod incumbent_tests;
pub mod options;
mod preview;
mod reapply;
mod routes;
mod starts;
mod store;
mod token;

pub use admission::is_open;
pub use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::Work;
pub use preview::previewed;
pub use routes::{ACTIVATED, ADMITTED, CONTEXT, REAPPLY};
pub use starts::{QUEUED, SYNCED};
pub use starts::{QUEUED, SYNCED};

/// As `PLATFORM_API_NATIVE_CONTEXTS` names these routes. They have no database of their own.
pub const NAME: &str = "catalog-promotions";

/// The context they belong to, as events, databases and counters name it.
const CATALOG: &str = "catalog";
