//! What operators ask of the projections: the work they start, cancel and follow, and the state of
//! the wakes that start projections. README.md says what each route answers.

pub mod agents;
mod attention;
mod connections;
mod days;
mod economics;
mod groups;
pub mod health;
#[cfg(test)]
mod incumbent_tests;
mod insights;
mod lookup;
mod operations;
mod order;
pub mod release;
mod routes;
mod status;
mod triage;
mod wakes;

pub use routes::{CONNECTIONS, CONTEXT};

/// The mount, and the control database behind it. It is no bounded context.
pub const NAME: &str = "platform-control";
/// The setting with that database's address, which is no `DATABASE_URL_` of a context.
pub const DATABASE: &str = "PLATFORM_CONTROL_DATABASE_URL";
