//! What Platform Operations tells operators of the work that waits for them, what they do about it, and what
//! people say of the site, for the platform API's native host. README.md lists the routes, those left to
//! the TypeScript, and the database access they need.

mod alerts;
mod attention;
mod cases;
mod comparisons;
mod decisions;
mod endings;
mod feedback;
mod flows;
#[cfg(test)]
mod incumbent_tests;
mod list;
mod moderation;
mod operators;
mod participants;
mod parties;
mod policies;
mod queue;
mod remedies;
mod remedy_policy;
mod remedy_rules;
mod remedy_terms;
mod reported;
mod routes;
mod saying;
mod steps;

pub use routes::CONTEXT;

/// The context, as events, databases and counters name it.
const NAME: &str = "platform-operations";
