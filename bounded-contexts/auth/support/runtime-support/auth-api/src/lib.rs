//! Where a person is signed in and with what, and how that ends, for the platform API's native host. README.md lists the routes, what
//! is left to the TypeScript, and the database access they need.
//!
//! Auth keeps secrets. A test holds this crate to the tables and the columns it names, and to the one file each
//! secret may be named in. What it reads is personal as well: nothing here may put a value into a failure or a
//! log.

mod acceptance;
mod accepting;
mod admission;
mod agent_grants;
pub mod agents;
mod attempts;
mod changes;
mod choosing;
mod claiming;
mod companies;
mod current;
mod destinations;
mod first_proof;
pub mod for_checkout;
mod guests;
#[cfg(test)]
mod incumbent_tests;
mod invitations;
mod links;
mod notice;
mod others;
mod outbox;
mod passkey_making;
mod passkey_removal;
mod passkey_sign_in;
mod passkeys;
mod password_change;
mod passwords;
pub mod persona;
mod phone_codes;
pub mod platform_admin;
mod providers;
mod reached;
mod registering;
mod requests;
mod routes;
mod secrets;
mod sessions;
mod sites;
mod social;
mod starting;
mod strength;
mod switched_off;
mod webauthn;
mod webauthn_new;

pub use routes::CONTEXT;

use chase_sets_api_mounts::{Failed, coerce};
use serde_json::Value;

/// The context, as events, databases and counters name it.
const NAME: &str = "auth";

/// A member of a body as the text `String(member ?? "")` makes of it.
fn member(body: &Value, name: &str) -> Result<String, Failed> {
    let text = coerce::text(body.get(name));
    text.ok_or_else(|| Failed("a member that is no text".into()))
}

/// Whether a member counts as said, as `if (member)` has it.
fn is_said(member: &Value) -> bool {
    match member {
        Value::Null => false,
        Value::Bool(is_so) => *is_so,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub const SIGNED_OUT: &str = "Authentication required.";
pub const FORBIDDEN: &str = "Forbidden.";
