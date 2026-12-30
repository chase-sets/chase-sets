//! The reads of what an account pays: its payments, the orders it is about to pay and what that
//! costs, its saved payment methods and what it added to its balance, for the platform API's native
//! host. README.md lists them and the database access they need.

mod checkout;
mod disputes;
mod fees;
mod fold;
mod funding;
#[cfg(test)]
mod incumbent_tests;
mod methods;
mod orders;
mod payments;
mod routes;

pub use routes::CONTEXT;

use chase_sets_api_mounts::{Failed, rows};
use serde_json::{Map, Value};

/// The context, as events, databases and counters name it.
const NAME: &str = "payments";

type Row = Map<String, Value>;

/// A column that is never null.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    let text = row.get(column).and_then(Value::as_str);
    text.ok_or_else(rows::unread)
}

/// These fields of an object, each under its new name. What is not there is not answered.
fn renamed(from: &Value, names: &[(&str, &str)]) -> Row {
    let fields = names.iter().filter_map(|(name, field)| {
        let value = from.get(field)?;
        Some(((*name).to_owned(), value.clone()))
    });
    fields.collect()
}
