//! What a person reads of themselves, of their account and of who belongs to it in Identity, and what
//! they change of it, for the platform API's native host. README.md lists it, what is left to the
//! TypeScript, and the database access it needs.
//!
//! Most of it is personal data. Nothing here may put a value it has read into a failure or a log.

mod accepting;
mod account_commands;
mod accounts;
mod activation;
mod address_checks;
mod addresses;
pub mod agents;
mod agreements;
mod api_key_changes;
mod api_keys;
mod attempts;
mod books;
mod capabilities;
mod changes;
mod closing;
mod cohort;
mod commands;
mod consents;
mod contact_proof;
mod display;
mod fences;
pub mod for_auth;
mod guests;
mod history;
mod hub;
#[cfg(test)]
mod incumbent_tests;
mod invitations;
mod list;
mod logins;
mod members;
mod memberships;
mod names;
mod owners;
pub mod platform_admin;
mod preference_changes;
mod preference_forms;
mod preferences;
mod registering;
mod registration_consent;
mod reports;
mod routes;
mod shapes;
mod switched_off;
mod user_commands;
mod users;
mod wallet;

pub use activation::GOVERNED as POLICIES;
pub use display::primary_email;
pub use history::{
    Membership, UNKNOWN as OPERATOR_UNKNOWN, denies_operator, is_operator, membership, operates,
    operates_still,
};
pub use routes::CONTEXT;
pub use switched_off::{SwitchedOff, switched_off};

use chase_sets_api_mounts::{Answer, Failed, rows};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Map, Value};

/// The context, as events, databases and counters name it.
const NAME: &str = "identity";

pub const SIGNED_OUT: &str = "Authentication required.";
pub const FORBIDDEN: &str = "Forbidden.";

type Row = Map<String, Value>;

fn forbidden() -> Answer {
    Answer::error(StatusCode::FORBIDDEN, "authorization_forbidden", FORBIDDEN)
}

/// An answer nobody on the way may keep.
fn uncached(mut answer: Answer) -> Answer {
    let control = HeaderValue::from_static("no-store");
    answer.headers.push((header::CACHE_CONTROL, control));
    answer
}

/// A row, or that there is none.
fn found(row: Option<Row>, missing: &str) -> Answer {
    match row {
        Some(row) => Answer::ok(Value::Object(row)),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", missing),
    }
}

/// A row that belongs to somebody, for them and for an administrator. `own` is the column that names whom,
/// and who asks.
fn owned(row: Option<Row>, own: (&str, &str), is_admin: bool, missing: &str) -> Answer {
    let is_anothers = |row: &Row| some(row.get(own.0)) != Some(own.1);
    match row {
        Some(row) if !is_admin && is_anothers(&row) => forbidden(),
        row => found(row, missing),
    }
}

/// An id trimmed. Only its prefix is looked at: `parseTypedIdBoundary`. The host's error handler tells
/// the sentence alone.
fn id<'a>(given: &'a str, prefix: &str, field: &str) -> Result<&'a str, Answer> {
    let given = chase_sets_projection_runner::js::trim(given);
    let is_one = given
        .strip_prefix(prefix)
        .is_some_and(|rest| rest.starts_with('_'));
    if is_one {
        return Ok(given);
    }
    let message = format!("{field} must start with {prefix}_.");
    Err(Answer::error(
        StatusCode::BAD_REQUEST,
        "validation_failed",
        &message,
    ))
}

/// `sha256:` and a digest, as texts and settings are named by one.
fn is_fingerprint(text: &str) -> bool {
    let is_digit = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    let digest = text.strip_prefix("sha256:");
    digest.is_some_and(|digest| digest.len() == 64 && digest.bytes().all(is_digit))
}

/// A text that is there and not empty.
fn some(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// A column that is text in every row.
fn text(row: &Row, column: &str) -> Result<String, Failed> {
    let text = row.get(column).and_then(Value::as_str);
    text.map(str::to_owned).ok_or_else(rows::unread)
}

/// A count, which a statement answers as a number or, from `bigint`, as text.
fn counted(rows: &[Row], column: &str) -> Result<i64, Failed> {
    let count = rows.first().and_then(|row| row.get(column));
    let count = count.and_then(|count| match count {
        Value::String(text) => text.parse().ok(),
        count => count.as_i64(),
    });
    count.ok_or_else(rows::unread)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_row_is_for_whose_it_is_and_for_an_administrator() {
        let told = |account: Option<&str>, is_admin| {
            let row =
                account.map(|account| Row::from_iter([("account_id".into(), account.into())]));
            owned(row, ("account_id", "acc_1"), is_admin, "Nothing.")
        };
        for is_admin in [false, true] {
            assert_eq!(told(None, is_admin).status, StatusCode::NOT_FOUND);
            let own = told(Some("acc_1"), is_admin);
            assert_eq!(own, Answer::ok(json!({ "account_id": "acc_1" })));
        }
        for other in ["acc_2", ""] {
            assert_eq!(told(Some(other), false), forbidden());
            assert_eq!(told(Some(other), true).status, StatusCode::OK);
        }
    }

    #[test]
    fn an_id_is_known_by_its_prefix_alone() {
        assert_eq!(id(" acc_1\u{feff}", "acc", "accountId"), Ok("acc_1"));
        assert_eq!(id("acc_", "acc", "accountId"), Ok("acc_"));
        for refused in ["", "acc", "ACC_1", "usr_1"] {
            let told = id(refused, "acc", "accountId").unwrap_err();
            assert_eq!(told.status, StatusCode::BAD_REQUEST);
            assert_eq!(
                told.body.to_string(),
                r#"{"error":{"code":"validation_failed","message":"accountId must start with acc_."}}"#
            );
        }
    }
}
