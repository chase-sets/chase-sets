//! What an account reads of its purchases and sales, how either side cancels one, and the postage
//! policies an operator keeps, for the platform API's native host. README.md lists the routes and the
//! database access they need.

pub mod agent_changes;
pub mod agent_reads;
pub mod agents;
mod cancel;
mod changes;
mod checkout;
mod cleanup;
pub mod for_checkout;
#[cfg(test)]
mod incumbent_tests;
pub mod interrupted;
mod orders;
mod postage;
mod postage_changes;
mod review;
mod routes;
mod shipping_rates;

pub use routes::CONTEXT;
pub use shipping_rates::GOVERNED as POLICIES;

use chase_sets_api_mounts::{Answer, Failed, Page, Query, coerce, rows};
use http::StatusCode;
use serde_json::{Map, Value};

/// The context, as events, databases and counters name it.
const NAME: &str = "ordering";

type Row = Map<String, Value>;

/// Which part of a list is asked for, as every list here reads it.
fn page(query: &Query) -> Result<Page, Answer> {
    Page::held(query, USUAL, 250.0)
}

const USUAL: f64 = 50.0;

/// The number a caller gave, as `JSON.stringify` writes it back.
fn echoed(given: Option<&str>, usual: f64) -> Value {
    number(given.map_or(usual, coerce::number_of))
}

/// One JavaScript has, as `JSON.stringify` writes it.
fn number(number: f64) -> Value {
    rows::whole(number.abs()).map_or(Value::from(number), |whole| {
        Value::from(if number < 0.0 { -whole } else { whole })
    })
}

/// A count that a statement answers as text.
fn counted(row: Option<&Row>, column: &str) -> Result<i64, Failed> {
    let count = row.and_then(|row| row.get(column)?.as_str()?.parse().ok());
    count.ok_or_else(rows::unread)
}

fn not_found(message: &str) -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_is_told_back_as_it_was_given() {
        for (given, told) in [
            (None, "50"),
            (Some(""), "0"),
            (Some("-0"), "0"),
            (Some("7"), "7"),
            (Some("-3"), "-3"),
            (Some("1e3"), "1000"),
            (Some("250.5"), "250.5"),
            (Some("Infinity"), "null"),
            (Some("ten"), "null"),
        ] {
            assert_eq!(echoed(given, USUAL).to_string(), told, "{given:?}");
        }
    }
}
