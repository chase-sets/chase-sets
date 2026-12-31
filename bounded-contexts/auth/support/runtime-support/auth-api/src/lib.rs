//! Where a person is signed in and with what, and how that ends, for the platform API's native host. README.md lists the routes, what
//! is left to the TypeScript, and the database access they need.
//!
//! Auth keeps secrets, and this crate reads none of them. A test holds it to the tables and the
//! columns it names. What it does read is personal: nothing here may put a value into a failure or a
//! log.

mod changes;
mod current;
#[cfg(test)]
mod incumbent_tests;
mod passkeys;
mod passwords;
mod providers;
mod routes;
mod sessions;

pub use routes::CONTEXT;

/// The context, as events, databases and counters name it.
const NAME: &str = "auth";

pub const SIGNED_OUT: &str = "Authentication required.";
pub const FORBIDDEN: &str = "Forbidden.";
