//! A seller's sales channels, for the platform API's native host. README.md lists the routes, those left to the
//! TypeScript, and the database access they need.

pub mod agents;
mod answers;
mod attention;
mod closing;
mod configuration;
mod connections;
pub mod connector;
mod coverage;
mod cursor;
mod differences;
mod drift;
mod earnings;
mod ebay;
mod governed;
mod history;
mod holds;
mod inbound;
#[cfg(test)]
mod incumbent_tests;
mod manual;
mod operations;
#[cfg(test)]
mod outbound_tests;
mod publication;
mod routes;
mod sale_changes;
mod sales;

/// How a connection to eBay is changed by who has its seller's answers: the transaction in which every grant
/// that rests on it has ended.
pub mod for_ebay {
    pub use crate::closing::{Fence, Stop, stream};
}

/// Looks at what the host's environment says of eBay before the host starts.
pub use connections::ebay::read as read_ebay;

pub use attention::of_account as attention_of;
pub use governed::GOVERNED as POLICIES;
pub use routes::{CONTEXT, PROJECTIONS};

use chase_sets_api_mounts::{Answer, Body, Caller, Failed, coerce, rows};
use chase_sets_event_store::{Context, Param, Session, Trace};
use chase_sets_projection_runner::{
    js,
    postgres::row::node_row,
    time::{self, Parsed},
};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// The context, as events, databases and counters name it.
const NAME: &str = "channels";

type Row = Map<String, Value>;

/// Who changes something, as an event says it.
fn made_by(caller: &Caller, trace: Option<Trace>) -> Context {
    Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace,
    }
}

/// What a body says, or none for one that is no JSON. An answer is why it was not read to its end.
async fn sent(body: Body) -> Result<Option<Value>, Answer> {
    Ok(coerce::parse(&body.read().await?))
}

/// Whether a text of it holds the one character that no text of the database does.
fn holds_null(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(list) => list.iter().any(holds_null),
        Value::Object(row) => row.values().any(holds_null),
        _ => false,
    }
}

/// `rows::all` on a connection the caller holds, whose transaction the statement is part of.
async fn read_on(
    session: &mut Session,
    sql: &str,
    binds: &[Param<'_>],
) -> Result<Vec<Row>, Failed> {
    let rows = session.query(sql, binds).await?;
    let rows = rows.iter().map(node_row).collect::<Result<_, _>>();
    rows.map_err(|_| rows::unread())
}

/// The same for rows that are made into something small one by one. They count only until all of them are.
async fn read_into<T>(
    session: &mut Session,
    sql: &str,
    binds: &[Param<'_>],
    mut make: impl FnMut(Row) -> Result<T, Failed>,
) -> Result<Vec<T>, Failed> {
    let made = session.query_into(sql, binds, |rows| {
        let rows = rows.iter().map(node_row);
        let made = rows.map(|row| make(row.map_err(|_| rows::unread())?));
        made.collect()
    });
    made.await?
}

/// `Number.MAX_SAFE_INTEGER`
const SAFE: f64 = 9_007_199_254_740_991.0;

/// `Number.isSafeInteger`
fn safe(number: f64) -> Option<i64> {
    (number.fract() == 0.0 && number.abs() <= SAFE).then_some(number as i64)
}

/// A column, as the row has it.
fn column<'a>(row: &'a Row, name: &str) -> Result<&'a Value, Failed> {
    row.get(name).ok_or_else(rows::unread)
}

/// The same, to be told as it is.
fn told(row: &Row, name: &str) -> Result<Value, Failed> {
    column(row, name).cloned()
}

/// A column that is text in every row.
fn text<'a>(row: &'a Row, name: &str) -> Result<&'a str, Failed> {
    column(row, name)?.as_str().ok_or_else(rows::unread)
}

/// `Number(value)` of a whole number that PostgreSQL writes as text, a count of a stored document,
/// or none, which is 0.
fn whole(value: Option<&Value>) -> Result<i64, Failed> {
    let number = match value {
        None | Some(Value::Null) => Some(0),
        Some(Value::String(text)) => text.parse().ok(),
        Some(value) => value.as_f64().and_then(safe),
    };
    number.ok_or_else(rows::unread)
}

/// `whole` of a column.
fn count(row: &Row, name: &str) -> Result<i64, Failed> {
    whole(Some(column(row, name)?))
}

/// The texts of a stored list. What is no text, and what is no list, counts for nothing.
fn texts(list: &Value) -> Vec<&str> {
    let list = list.as_array().into_iter().flatten();
    list.filter_map(Value::as_str).collect()
}

/// A time as milliseconds, of one a row or this process wrote.
fn millis(text: &str) -> Result<i64, Failed> {
    match time::parse(text) {
        Parsed::Ms(at) => Ok(at),
        _ => Err(rows::unread()),
    }
}

/// `toISOString`
fn iso(at: i64) -> Result<String, Failed> {
    time::iso(at).ok_or_else(rows::unread)
}

/// What there is of these words, joined, or none.
fn joined(words: &[Option<&str>]) -> Value {
    let words: Vec<&str> = words
        .iter()
        .flatten()
        .copied()
        .filter(|word| !word.is_empty())
        .collect();
    if words.is_empty() {
        return Value::Null;
    }
    words.join(" \u{b7} ").into()
}

/// `createHash("sha256").update(JSON.stringify(value)).digest("hex")`
fn digest(value: &Value) -> String {
    let digest = Sha256::digest(js::stringify(value));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A refusal that repeats its code as its message.
fn refused(status: StatusCode, code: &str) -> Answer {
    Answer::error(status, code, code)
}

/// A refusal that says no more than its code.
fn coded(status: StatusCode, code: &str) -> Answer {
    Answer::refused(status, code, None)
}

/// An answer no cache keeps.
fn unkept(mut answer: Answer, how: &'static str) -> Answer {
    let how = HeaderValue::from_static(how);
    answer.headers.push((header::CACHE_CONTROL, how));
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_whole_number_is_read_from_text_and_from_a_document() {
        for (value, number) in [
            (json!("7"), Some(7)),
            (json!(7), Some(7)),
            (json!(7.0), Some(7)),
            (json!(null), Some(0)),
            (json!("seven"), None),
            (json!(0.5), None),
            (json!(true), None),
        ] {
            assert_eq!(whole(Some(&value)).ok(), number, "{value}");
        }
        assert_eq!(whole(None), Ok(0));
        assert_eq!(safe(SAFE + 1.0), None);
        assert_eq!(safe(-0.0), Some(0));
    }

    #[test]
    fn a_null_character_is_found_wherever_a_text_is() {
        for (value, told) in [
            (json!({ "a": ["b", { "c": "d\0" }] }), true),
            (json!({ "a": ["\\u0000", 0, null, true] }), false),
        ] {
            assert_eq!(holds_null(&value), told, "{value}");
        }
    }

    #[test]
    fn words_are_joined_when_there_are_any() {
        let words = [Some("Base Set"), None, Some(""), Some("4/102")];
        assert_eq!(joined(&words), "Base Set \u{b7} 4/102");
        assert_eq!(joined(&[None, Some("")]), Value::Null);
    }

    #[test]
    fn a_list_tells_only_its_texts() {
        assert_eq!(texts(&json!(["a", 1, null, "b"])), ["a", "b"]);
        assert_eq!(texts(&json!("a")), [""; 0]);
    }
}
