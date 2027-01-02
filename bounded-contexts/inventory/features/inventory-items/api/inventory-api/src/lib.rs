//! What a seller and an operator read of Inventory, and the changes to where stock is kept, how much
//! there is, what a channel's listings are and what becomes of what came back, for the platform API's
//! native host. README.md lists them, those left to the TypeScript, and the database access they need.

mod acquired;
mod adjustments;
pub mod agent_changes;
pub mod agents;
mod allocations;
mod attempts;
mod cards;
mod certificates;
mod channel_sku_changes;
mod channel_skus;
mod checkout_sessions;
mod checkouts;
mod collisions;
mod comparison;
mod files;
pub mod for_attention;
pub mod for_checkout;
pub mod for_ebay;
mod holds;
mod import_commits;
mod import_creates;
mod import_rows;
mod import_stock;
mod imports;
#[cfg(test)]
mod incumbent_tests;
mod items;
mod jobs;
mod ledger;
mod listing_stock;
mod location_changes;
mod locations;
mod mutations;
mod new_items;
mod offline_sales;
mod printings;
mod receipt_cost;
mod receipts;
mod recovered;
mod recovered_changes;
mod reductions;
mod restock;
mod returned;
mod review_looks;
mod routes;
mod selection;
mod seller_skus;
mod slab_correction;
mod stock;
mod stock_intake;
mod switching;
mod switching_changes;
mod turnaround;

pub use routes::{CONTEXT, READ_BY_CHANGES, corrections_left};

use chase_sets_api_mounts::{Answer, Failed, Page, Query, coerce, rows};
use chase_sets_event_store::{FromSql, Row as Stored};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fmt::Write as _};

/// The context, as events, databases and counters name it.
pub const NAME: &str = "inventory";

type Row = Map<String, Value>;

const NOT_WHOLE: &str = "Ask for a page in whole numbers.";

fn not_found(message: &str) -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", message)
}

/// An `InventoryDomainError`, as the API answers one.
fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// The page a caller asks for, held within its bounds, or the answer to one not in whole numbers.
fn page(query: &Query, usual: f64, most: f64) -> Result<Page, Answer> {
    let refused = || Answer::error(StatusCode::BAD_REQUEST, "invalid_query", NOT_WHOLE);
    Page::exact(query, usual, most).ok_or_else(refused)
}

fn uncached(mut answer: Answer, control: &'static str) -> Answer {
    let control = HeaderValue::from_static(control);
    answer.headers.push((header::CACHE_CONTROL, control));
    answer
}

/// A column that is text in every row.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    row.get(column)
        .and_then(Value::as_str)
        .ok_or_else(rows::unread)
}

/// A column of a row that is read as it is stored.
fn column<'a, T: FromSql<'a>>(row: &'a Stored, name: &str) -> Result<T, Failed> {
    row.try_get(name).map_err(|_| rows::unread())
}

/// A count, which a statement answers as a number or, from `bigint`, as text.
fn counted(row: Option<&Row>, column: &str) -> Result<i64, Failed> {
    let count = row.and_then(|row| match row.get(column)? {
        Value::String(text) => text.parse().ok(),
        value => value.as_i64(),
    });
    count.ok_or_else(rows::unread)
}

/// `Number.isSafeInteger(Number(given ?? usual))`
fn safe(given: Option<&str>, usual: i64) -> Option<i64> {
    let number = given.map_or(usual as f64, coerce::number_of);
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number as i64)
}

/// Rows by the text one of their columns holds.
fn keyed(rows: Vec<Row>, column: &str) -> Result<HashMap<String, Row>, Failed> {
    rows.into_iter()
        .map(|row| Ok((text(&row, column)?.to_owned(), row)))
        .collect()
}

/// `typeof value === "object" && value !== null`
fn is_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// The SHA-256 of a text, in small hexadecimal digits.
fn digest(text: &str) -> String {
    hex(&Sha256::digest(text))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// A random UUID (version 4), in digits of either case.
fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => b"89abAB".contains(&byte),
            _ => byte.is_ascii_hexdigit(),
        })
}

/// Each text once, in the order it is first met.
fn distinct<'a>(texts: impl IntoIterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = std::collections::HashSet::new();
    let texts = texts.into_iter();
    texts.filter(|text| seen.insert(*text)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_number_is_whole_and_exact_or_none() {
        for (given, read) in [
            (None, Some(50)),
            (Some(""), Some(0)),
            (Some("-0"), Some(0)),
            (Some("-3"), Some(-3)),
            (Some("1e3"), Some(1_000)),
            (Some("9007199254740991"), Some(9_007_199_254_740_991)),
            (Some("9007199254740992"), None),
            (Some("1.5"), None),
            (Some("Infinity"), None),
            (Some("ten"), None),
        ] {
            assert_eq!(safe(given, 50), read, "{given:?}");
        }
    }

    #[test]
    fn a_text_is_kept_once_where_it_came_first() {
        assert_eq!(distinct(["b", "a", "b", "c", "a"]), ["b", "a", "c"]);
    }
}
