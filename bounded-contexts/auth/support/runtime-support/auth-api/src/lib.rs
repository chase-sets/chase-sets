//! Where a person is signed in and with what, and how that ends, for the platform API's native host. README.md lists the routes, what
//! is left to the TypeScript, and the database access they need.
//!
//! Auth keeps secrets. A test holds this crate to the tables and the columns it names, and to the one file each
//! secret may be named in. What it reads is personal as well: nothing here may put a value into a failure or a
//! log.

mod attempts;
mod changes;
mod choosing;
mod current;
mod destinations;
mod guests;
#[cfg(test)]
mod incumbent_tests;
mod passkey_sign_in;
mod passkeys;
mod passwords;
mod providers;
mod routes;
mod secrets;
mod sessions;
mod sites;
mod starting;
mod webauthn;

pub use routes::CONTEXT;

/// The context, as events, databases and counters name it.
const NAME: &str = "auth";

pub const SIGNED_OUT: &str = "Authentication required.";
pub const FORBIDDEN: &str = "Forbidden.";
