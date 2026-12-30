//! What operators ask of the projections: the work they start, cancel and follow, and the state of
//! the wakes that start projections. README.md says what each route answers.

mod groups;
#[cfg(test)]
mod incumbent_tests;
mod operations;
mod order;
mod routes;
mod status;
mod triage;
mod wakes;

pub use routes::CONTEXT;

/// The mount, and the control database behind it. It is no bounded context.
pub const NAME: &str = "platform-control";
