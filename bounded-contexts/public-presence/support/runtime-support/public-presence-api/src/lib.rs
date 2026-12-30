//! What Public Presence tells visitors of the waitlist and the promo bar and what they tell it of
//! themselves, what it tells the staff who look after both, the messages they put up and the waves
//! they let in, for the platform API's native host. README.md lists the routes, those left to the
//! TypeScript, and the database access they need.

mod addresses;
mod admission;
mod campaign;
mod cohort;
#[cfg(test)]
mod incumbent_tests;
mod message;
mod promo;
mod routes;
mod signup;
mod standing;
mod waitlist;
mod waves;

pub use routes::CONTEXT;

/// The context, as events, databases and counters name it.
const NAME: &str = "public-presence";
