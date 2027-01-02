//! The reads of a seller's listings, of what a product is offered for, of the offers buyers make, of the
//! reviews both write, of how a seller does and of the policies of listings, what buyers let be done with their
//! offers, what is written in reviews and
//! reported of them, what a seller changes of a listing, sets for the account and does with stock that is not on
//! sale, what a guest would sell, what a listing would come to, and what operators ask of listings, for the platform API's native
//! host. README.md lists them, those left to the TypeScript, and the database access they need.

mod account;
pub mod agents;
mod attempts;
mod authored_text;
mod authoring;
mod batch_changes;
mod batch_prepare;
mod batches;
mod changes;
pub mod collation;
mod commands;
mod consent;
pub mod consumer;
mod documents;
mod drafts;
mod evidence;
mod evidence_policy;
mod evidence_rules;
mod evidence_steps;
mod fees;
pub mod for_checkout;
pub mod for_inventory;
mod gate;
#[cfg(test)]
mod incumbent_tests;
mod listing;
mod listing_changes;
mod listing_create;
mod listing_photo_changes;
mod listing_photo_files;
mod listing_photo_lines;
mod listing_reports;
mod listing_snapshot;
mod listing_state;
mod listing_stock;
mod listings;
mod metrics;
mod offer;
mod offer_acceptance;
mod offer_changes;
mod offer_lifecycle;
mod offer_payment;
mod offer_policies;
mod offers;
mod outside;
mod payment_changes;
mod photos;
mod policy_changes;
mod policy_values;
mod previews;
mod public;
mod recovery;
mod reports;
mod reviews;
mod routes;
mod seller_settings;
mod streams;
mod supply;
mod targets;
mod time_away;
mod unlisted;
mod unlisted_changes;

pub use routes::{CONTEXT, READ_BY_CHANGES};

/// The policies whose values the policy console can judge here.
pub static POLICIES: &[chase_sets_policy_documents::governed::Governed] = &[
    gate::GOVERNED,
    consent::GOVERNED,
    policy_values::PACE,
    policy_values::REPORTS,
    policy_values::METRICS,
];

use chase_sets_api_mounts::{Answer, Failed, Page, Query, coerce, rows};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The context, as events, databases and counters name it.
pub const NAME: &str = "marketplace";
/// Who says what a seller is charged.
const TERMS: &str = "commercial-terms";
/// Who has the accounts that Commercial Terms does not have yet.
const IDENTITY: &str = "identity";
/// Who says what a product is worth now.
const PRICING: &str = "pricing";
/// Who says what a seller has in stock now.
const INVENTORY: &str = "inventory";
/// Where the order of an accepted offer takes its place.
const ORDERING: &str = "ordering";
const CHANNELS: &str = "channels";
/// Where the platform keeps which workers there are, and what each reads.
const CONTROL: &str = "control";

type Row = Map<String, Value>;

/// The largest number JavaScript counts to one by one.
const SAFE: f64 = 9_007_199_254_740_991.0;

/// `activeSupplyHoldQuantityJoinSql`: what is held of `item`, a row of the seller's stock.
const HELD: &str = "LEFT JOIN LATERAL ( \
    SELECT COALESCE(SUM(supply_hold.quantity), 0)::integer AS held_quantity \
    FROM marketplace_supply_holds AS supply_hold \
    WHERE supply_hold.item_id = item.item_id AND supply_hold.status = 'active' \
    ) AS active_holds ON TRUE";

/// The number a caller gave, as it is told back: none for what is no number.
fn echoed(given: Option<&str>, usual: f64) -> Value {
    Value::from(given.map_or(usual, coerce::number_of))
}

/// A count, which a statement answers as text or, from `integer`, as a number.
fn counted(row: Option<&Row>, column: &str) -> Result<i64, Failed> {
    let count = row.and_then(|row| match row.get(column)? {
        Value::String(text) => text.parse().ok(),
        value => value.as_i64(),
    });
    count.ok_or_else(rows::unread)
}

/// A column that is text in every row.
fn text<'a>(row: &'a Row, column: &str) -> Result<&'a str, Failed> {
    row.get(column)
        .and_then(Value::as_str)
        .ok_or_else(rows::unread)
}

/// The texts of a stored list. What is no text, and what is no list, counts for nothing.
fn texts(list: Option<&Value>) -> Vec<String> {
    let list = list.and_then(Value::as_array).into_iter().flatten();
    list.filter_map(Value::as_str).map(str::to_owned).collect()
}

/// `typeof value === "object" && value !== null`
fn is_object(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// A stored list, or an empty one for anything else.
fn or_empty(value: &mut Value) {
    if !value.is_array() {
        *value = json!([]);
    }
}

/// A stored object, or none for anything else.
fn or_none(value: &mut Value) {
    if !is_object(value) {
        *value = Value::Null;
    }
}

/// Where stock is sent from. Stored as anything but an object, it is an address without a word in it.
fn or_no_address(value: &mut Value) {
    if !is_object(value) {
        *value = json!({
            "name": "",
            "line1": "",
            "city": "",
            "state": "",
            "postalCode": "",
            "country": "US",
        });
    }
}

/// Columns, and what each is told as when it holds a value of another kind.
type Kinds = [(&'static str, fn(&mut Value))];

fn mended(row: &mut Row, kinds: &Kinds) -> Result<(), Failed> {
    for (column, mend) in kinds {
        mend(row.get_mut(*column).ok_or_else(rows::unread)?);
    }
    Ok(())
}

/// A page of a list, as most lists here are told.
fn page<T: Into<Value>>(items: Vec<T>, total: i64) -> Value {
    let count = items.len();
    json!({ "items": Value::from(items), "total": total, "count": count })
}

/// What a caller reads whose limit, offset or time is none.
const UNREAD: &str = "Use whole numbers for the page, and a full date and time with its time zone.";

fn unread() -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "invalid_query", UNREAD)
}

/// `parsePage`, held within the range of its read.
fn asked(query: &Query, usual: f64, most: f64) -> Result<Page, Answer> {
    Page::exact(query, usual, most).ok_or_else(unread)
}

/// A refusal that says no more than its code.
fn refused(status: StatusCode, code: &str) -> Answer {
    Answer::refused(status, code, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js;

    #[test]
    fn a_number_is_told_back_as_it_was_given() {
        for (given, told) in [
            (None, "50"),
            (Some(""), "0"),
            (Some("-0"), "0"),
            (Some("-3"), "-3"),
            (Some("1e3"), "1000"),
            (Some("250.5"), "250.5"),
            (Some("Infinity"), "null"),
            (Some("ten"), "null"),
        ] {
            assert_eq!(js::stringify(&echoed(given, 50.0)), told, "{given:?}");
        }
    }

    #[test]
    fn a_stored_value_of_another_kind_is_told_as_nothing() {
        let told = |mut value: Value, or: fn(&mut Value)| {
            or(&mut value);
            value
        };
        let address = told(Value::Null, or_no_address);
        assert_eq!(address["country"], "US");
        assert_eq!(address["line1"], "");
        for value in [json!({ "a": 1 }), json!([1])] {
            assert_eq!(told(value.clone(), or_none), value);
            assert_eq!(told(value.clone(), or_no_address), value);
        }
        assert_eq!(told(json!("text"), or_none), Value::Null);
        assert_eq!(told(json!({ "a": 1 }), or_empty), json!([]));
        assert_eq!(texts(Some(&json!(["a", 1, null, "b"]))), ["a", "b"]);
        assert_eq!(texts(Some(&json!("a"))), [""; 0]);
    }
}
