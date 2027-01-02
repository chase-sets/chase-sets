//! What Checkout answers of a checkout, most of it from its own tables and streams alone: a cart and
//! whether it can be bought, a checkout session, a Sell List, what it comes to and what a seller needs to
//! confirm it, what a buyer's payment came to, what became of a command, and what support finds under a
//! reference. For the platform API's native host. README.md lists them and the database access they need.

pub mod agents;
mod attempts;
mod cart;
mod cart_attempt;
mod cart_commands;
mod cart_merge;
mod cart_state;
mod confirm;
mod delivered_quote;
#[cfg(test)]
mod incumbent_tests;
mod list_change;
mod list_checkout;
mod list_claims;
mod list_confirm;
mod list_confirmation;
mod list_handoff;
mod list_lines;
mod list_merge;
mod list_plan;
mod list_readiness;
mod list_review;
mod list_sale;
mod list_screen;
mod list_seller;
mod offer_match;
mod others;
mod payments;
mod readiness;
mod receipts;
mod routes;
mod sell_list;
mod session_address;
mod session_cancel;
mod session_change;
mod session_entry;
mod session_preview;
mod session_start;
mod session_state;
mod sessions;
mod signals;
mod support;

pub use routes::{ASKING_STRIPE, CONTEXT, READ_BY_CHANGES};

use chase_sets_api_mounts::{Answer, Failed, rows};
use http::StatusCode;
use serde_json::{Map, Value};

/// The context, as events, databases and counters name it.
pub const NAME: &str = "checkout";

type Row = Map<String, Value>;

/// A column that is never null.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    let text = row.get(column).and_then(Value::as_str);
    text.ok_or_else(rows::unread)
}

fn whole(row: &Row, column: &str) -> Result<i64, Failed> {
    let whole = row.get(column).and_then(Value::as_i64);
    whole.ok_or_else(rows::unread)
}

/// `mapSelectedOptions`: what is stored as anything but a list counts as none.
fn listed_options(row: &mut Row) {
    if let Some(options) = row.get_mut("selected_options")
        && !options.is_array()
    {
        *options = Value::Array(Vec::new());
    }
}

fn found(row: Option<Row>, missing: &str) -> Answer {
    match row {
        Some(row) => Answer::ok(row.into()),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", missing),
    }
}
