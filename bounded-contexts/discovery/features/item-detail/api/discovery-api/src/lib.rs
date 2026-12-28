//! The item, set, listing, seller and category reads of the marketplace, what helps to search it, the
//! two lists an account keeps there and what operators read of Google Shopping, for the platform API's
//! native host. README.md lists them and
//! the database access they need.

mod account;
mod categories;
#[cfg(test)]
mod incumbent_tests;
mod items;
mod market;
mod printings;
mod routes;
mod search;
mod shopping;
mod similar;

pub use routes::CONTEXT;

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
