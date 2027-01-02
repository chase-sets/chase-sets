//! The item, set, listing, seller and category reads of the marketplace, what helps to search it, the
//! two lists an account keeps there, its Product Alerts and those of guests, and what operators read and
//! ask of Google Shopping, for the platform API's native host. README.md lists them and the database
//! access they need.

mod account;
pub mod agents;
mod alerts;
mod budget;
mod card_sets;
mod categories;
mod counts;
mod guest_alerts;
#[cfg(test)]
mod incumbent_tests;
mod items;
mod maker;
mod market;
mod meaning;
mod printings;
mod products;
mod recent;
mod refusal;
mod routes;
mod search;
mod searching;
mod set_directory;
mod shopping;
mod shopping_jobs;
mod signals;
mod similar;
mod vocabulary;

pub use routes::CONTEXT;
pub use vocabulary::GOVERNED as POLICIES;

/// Whether these settings let this process search as the TypeScript API may. Without them
/// `GET /items` is that API's, and an agent's search of the catalog.
pub fn can_search(setting: impl Fn(&str) -> Option<String>) -> bool {
    meaning::told(setting).is_some()
}

use chase_sets_api_mounts::{Answer, Failed};
use http::StatusCode;
use serde_json::Value;

/// The context, as events, databases and counters name it.
const NAME: &str = "discovery";

/// An answer as the read models tell it.
fn told(status: u16, body: Value) -> Result<Answer, Failed> {
    let status = StatusCode::from_u16(status).map_err(|_| Failed("no such status".into()))?;
    Ok(Answer::new(status, body))
}
