use crate::{Parameter, Select};
use serde_json::Value;

const DETAIL_SQL: &str = concat!(
    "SELECT *, ",
    r#"to_char(source_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS source_updated_at, "#,
    r#"to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at, "#,
    r#"to_char(promoted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS promoted_at, "#,
    r#"to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at "#,
    "FROM catalog_source_observations WHERE observation_id = $1",
);

// Mirrored from the Catalog provider data governance redactor, not the sampled-data
// sanitizer. Mounted parity compares these behaviors before any reader is selected.
const REDACTED_SEGMENTS: &[&str] = &[
    "authorization",
    "cookie",
    "token",
    "secret",
    "password",
    "sellerid",
    "sellerkey",
    "sellername",
    "selleremail",
    "email",
    "phone",
    "price",
    "marketprice",
    "inventory",
    "quantity",
    "listing",
];

pub fn plan(observation_id: &str) -> Select<'_> {
    Select {
        sql: DETAIL_SQL.to_owned(),
        parameters: vec![Parameter::Text(observation_id)],
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct InvalidDetailRow;

/// Convert the first projected row to the public detail body. Missing rows are
/// not malformed rows; the HTTP host still owns auth, status, and localization.
pub fn body(rows: Vec<Value>) -> Result<Option<Value>, InvalidDetailRow> {
    let Some(mut first) = rows.into_iter().next() else {
        return Ok(None);
    };
    let payload = first
        .as_object_mut()
        .ok_or(InvalidDetailRow)?
        .get_mut("source_payload")
        .ok_or(InvalidDetailRow)?;
    redact(payload);
    Ok(Some(first))
}

fn redact(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(redact),
        Value::Object(fields) => {
            for (key, field) in fields {
                // None of the governed substrings contains a path separator;
                // a matching ancestor is replaced before visiting descendants.
                let key = key.to_lowercase();
                if REDACTED_SEGMENTS.iter().any(|&term| key.contains(term)) {
                    *field = Value::String("<redacted>".to_owned());
                } else {
                    redact(field);
                }
            }
        }
        _ => {}
    }
}
