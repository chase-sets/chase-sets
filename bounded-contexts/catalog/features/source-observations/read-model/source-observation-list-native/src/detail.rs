use crate::{Parameter, Select};
use serde_json::Value;
use std::{collections::BTreeMap, sync::OnceLock};

const DETAIL_SQL: &str = concat!(
    "SELECT *, ",
    r#"to_char(source_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS source_updated_at, "#,
    r#"to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at, "#,
    r#"to_char(promoted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS promoted_at, "#,
    r#"to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at "#,
    "FROM catalog_source_observations WHERE observation_id = $1",
);

const REDACTION_POLICY: &str =
    include_str!("../../../domain/provider-data-redaction-patterns.json");
static REDACTED_SEGMENTS: OnceLock<Option<Vec<String>>> = OnceLock::new();

fn parse_redaction_policy(source: &str) -> Option<Vec<String>> {
    let mut groups = serde_json::from_str::<BTreeMap<String, Vec<String>>>(source).ok()?;
    let mut shared = groups.remove("sharedSensitivePathPatterns")?;
    let commerce = groups.remove("providerControlledCommercePatterns")?;
    if !groups.is_empty() || shared.is_empty() || commerce.is_empty() {
        return None;
    }
    shared.extend(commerce);
    for term in &mut shared {
        // A single segment may contain the pattern; no pattern spans a separator.
        if term.is_empty() || !term.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
            return None;
        }
        term.make_ascii_lowercase();
    }
    Some(shared)
}

pub fn plan(observation_id: &str) -> Select<'_> {
    Select {
        sql: DETAIL_SQL.to_owned(),
        parameters: vec![Parameter::Text(observation_id)],
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum DetailError {
    InvalidRow,
    InvalidRedactionPolicy,
}

/// Convert the first projected row to the public detail body. Missing rows are
/// not malformed rows; the HTTP host still owns auth, status, and localization.
pub fn body(rows: Vec<Value>) -> Result<Option<Value>, DetailError> {
    let Some(mut first) = rows.into_iter().next() else {
        return Ok(None);
    };
    let payload = first
        .as_object_mut()
        .ok_or(DetailError::InvalidRow)?
        .get_mut("source_payload")
        .ok_or(DetailError::InvalidRow)?;
    let patterns = REDACTED_SEGMENTS
        .get_or_init(|| parse_redaction_policy(REDACTION_POLICY))
        .as_deref()
        .ok_or(DetailError::InvalidRedactionPolicy)?;
    redact(payload, patterns);
    Ok(Some(first))
}

fn redact(value: &mut Value, patterns: &[String]) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(|item| redact(item, patterns)),
        Value::Object(fields) => {
            for (key, field) in fields {
                // None of the governed substrings contains a path separator;
                // a matching ancestor is replaced before visiting descendants.
                let key = key.to_lowercase();
                if patterns.iter().any(|term| key.contains(term)) {
                    *field = Value::String("<redacted>".to_owned());
                } else {
                    redact(field, patterns);
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_both_groups_and_a_supported_nonempty_pattern_in_each() {
        assert!(parse_redaction_policy(REDACTION_POLICY).is_some());
        for invalid in [
            r#"{"sharedSensitivePathPatterns":["token"]}"#,
            r#"{"sharedSensitivePathPatterns":["token"],"providerControlledCommercePatterns":[]}"#,
            r#"{"sharedSensitivePathPatterns":[""],"providerControlledCommercePatterns":["price"]}"#,
            r#"{"sharedSensitivePathPatterns":["sell.er"],"providerControlledCommercePatterns":["price"]}"#,
            r#"{"sharedSensitivePathPatterns":["token"],"providerControlledCommercePatterns":["price"],"unknown":[]}"#,
        ] {
            assert_eq!(parse_redaction_policy(invalid), None);
        }
    }
}
