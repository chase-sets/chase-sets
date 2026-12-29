//! The reads of what an account sends and is sent, of how it ships, and of what comes back to a
//! facility, for the platform API's native host. README.md lists them, those left to the TypeScript,
//! and the database access they need.

mod actions;
mod command_center;
#[cfg(test)]
mod incumbent_tests;
mod preferences;
mod recovery;
mod returns;
mod routes;
mod setup;
mod shipments;

pub use routes::CONTEXT;

use chase_sets_api_mounts::{Failed, rows};
use serde_json::{Map, Value};

/// The context, as events, databases and counters name it.
const NAME: &str = "fulfillment";

type Row = Map<String, Value>;

/// A column that is text in every row.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    row.get(column)
        .and_then(Value::as_str)
        .ok_or_else(rows::unread)
}

/// A column that is a list in every row.
fn list<'a>(row: &'a Row, column: &str) -> Result<&'a [Value], Failed> {
    let list = row.get(column).and_then(Value::as_array);
    list.map(Vec::as_slice).ok_or_else(rows::unread)
}
