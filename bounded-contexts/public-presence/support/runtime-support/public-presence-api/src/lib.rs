//! What Public Presence tells visitors of the waitlist, the promo bar and the policies its help pages
//! cite, what they tell it of themselves and do there, what it tells the staff who look after the first
//! two, the messages they put up and the waves they let in, for the platform API's native host. README.md
//! lists the routes and the database access they need.

mod addresses;
mod admission;
mod analytics;
mod campaign;
mod cohort;
mod emails;
pub mod first_policies;
#[cfg(test)]
mod incumbent_tests;
mod joining;
mod message;
mod policy_values;
mod promo;
mod referral;
mod routes;
mod signup;
mod standing;
mod waitlist;
mod waves;

use chase_sets_policy_documents::governed::Governed;
pub use routes::CONTEXT;

/// What an operator sets at the policy console.
pub static POLICIES: &[Governed] = &[waves::GOVERNED, emails::GOVERNED];

/// The context, as events, databases and counters name it.
const NAME: &str = "public-presence";
