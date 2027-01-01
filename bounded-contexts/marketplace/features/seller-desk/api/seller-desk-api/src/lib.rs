//! What waits for a seller, from every context that has something for them, for the platform API's native
//! host. README.md says what is told and the database access it needs.

pub mod agents;
#[cfg(test)]
mod incumbent_tests;
mod queue;
mod routes;
mod sources;

pub use routes::CONTEXT;

/// As `PLATFORM_API_NATIVE_CONTEXTS` names it. It has no database of its own.
pub const NAME: &str = "seller-desk";
