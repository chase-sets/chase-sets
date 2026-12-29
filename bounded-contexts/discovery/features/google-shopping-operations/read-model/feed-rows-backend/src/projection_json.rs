use serde::{Deserialize, Deserializer, de::Error};
use serde_json::Value;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::response::ProjectionIssue;

pub(crate) fn json_column<'de, D: Deserializer<'de>>(value: D) -> Result<Value, D::Error> {
    match Value::deserialize(value)? {
        Value::String(text) => {
            serde_json::from_str(&text).map_err(|_| D::Error::custom("invalid feed JSON column"))
        }
        value => Ok(value),
    }
}

/// A time as a reader has it: its milliseconds, or the text a JS Date has of them.
#[derive(Deserialize)]
#[serde(untagged)]
enum Moment {
    Millis(i64),
    Text(String),
}

impl Moment {
    fn millis<E: Error>(self) -> Result<i64, E> {
        let text = match self {
            Self::Millis(millis) => return Ok(millis),
            Self::Text(text) => text,
        };
        let at = OffsetDateTime::parse(&text, &Rfc3339).map_err(|_| E::custom("invalid time"))?;
        i64::try_from(at.unix_timestamp_nanos().div_euclid(1_000_000))
            .map_err(|_| E::custom("invalid time"))
    }
}

pub fn moment<'de, D: Deserializer<'de>>(value: D) -> Result<i64, D::Error> {
    Moment::deserialize(value)?.millis()
}

pub fn optional_moment<'de, D: Deserializer<'de>>(value: D) -> Result<Option<i64>, D::Error> {
    let moment = Option::<Moment>::deserialize(value)?;
    moment.map(Moment::millis).transpose()
}

pub fn reasons<'de, D: Deserializer<'de>>(value: D) -> Result<Vec<String>, D::Error> {
    let Value::Array(entries) = json_column(value)? else {
        return Ok(Vec::new());
    };
    let mut reasons = Vec::with_capacity(entries.len());
    for entry in entries {
        let reason = as_js_string(&entry)
            .ok_or_else(|| D::Error::custom("invalid feed exclusion reason"))?;
        if !reason.is_empty() {
            reasons.push(reason);
        }
    }
    Ok(reasons)
}

fn as_js_string(value: &Value) -> Option<String> {
    Some(match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".to_owned(),
        Value::Bool(value) => value.to_string(),
        Value::Number(number) => ryu_js::Buffer::new().format(number.as_f64()?).to_owned(),
        Value::Object(fields) => {
            // A JSON property can shadow Object.prototype.toString but cannot be callable.
            if fields.contains_key("toString") {
                return None;
            }
            "[object Object]".to_owned()
        }
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    Some(String::new())
                } else {
                    as_js_string(item)
                }
            })
            .collect::<Option<Vec<_>>>()?
            .join(","),
    })
}

pub fn issues<'de, D: Deserializer<'de>>(value: D) -> Result<Vec<ProjectionIssue>, D::Error> {
    let Value::Array(entries) = json_column(value)? else {
        return Ok(Vec::new());
    };
    Ok(entries
        .into_iter()
        // In the incumbent, arrays are objects with none of these named fields.
        .filter(|entry| entry.is_object() || entry.is_array())
        .map(|entry| ProjectionIssue {
            code: entry.get("code").and_then(Value::as_str).map(str::to_owned),
            known: entry.get("known").and_then(Value::as_bool),
            resolved_at: entry
                .get("resolvedAt")
                .and_then(Value::as_str)
                .map(str::to_owned),
        })
        .collect())
}
