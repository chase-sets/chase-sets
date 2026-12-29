//! What Public Presence tells visitors of the waitlist and the promo bar, what it tells the staff who
//! look after both, and the messages they put up, for the platform API's native host. README.md lists the routes, those left to
//! the TypeScript, and the database access they need.

mod addresses;
mod campaign;
#[cfg(test)]
mod incumbent_tests;
mod message;
mod promo;
mod routes;
mod standing;
mod waitlist;
mod waves;

pub use routes::CONTEXT;

/// The context, as events, databases and counters name it.
const NAME: &str = "public-presence";
