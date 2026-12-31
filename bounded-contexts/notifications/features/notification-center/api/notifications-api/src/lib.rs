//! The notification center and preference routes of the platform API, and those providers call, for its
//! native host.
//! README.md says what each route answers.

mod feed;
#[cfg(test)]
mod incumbent_tests;
mod preferences;
mod routes;
pub mod webhooks;

pub use routes::CONTEXT;

/// The context, as events, databases and counters name it.
const NAME: &str = "notifications";
