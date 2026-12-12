use serde::Deserialize;
use serde_json::Value;

use crate::{Plan, Write, contents, items, structures};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTransportEvent {
    #[serde(rename = "type")]
    pub(crate) event_type: String,
    stream_id: Option<String>,
    pub(crate) data: Value,
    global_position: Option<String>,
    timing: Timing,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Timing {
    recorded_at: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    UnknownEvent,
    WrongStream,
    InvalidPayload(&'static str),
}

pub(crate) type Decoded<T> = Result<T, DecodeError>;

impl CatalogTransportEvent {
    pub fn plan(&self) -> Decoded<Plan> {
        if !self.data.is_object() {
            return Err(DecodeError::InvalidPayload("data"));
        }
        let (id, write) = match self.event_type.as_str() {
            "catalog.product-contents.resolved" => contents::plan(&self.data)?,
            name if name.starts_with("catalog.catalog-item.") => {
                let (id, item) = items::plan(self)?;
                (id, Write::Item(item))
            }
            _ => structures::plan(self)?,
        };
        Ok(Plan {
            id: id.into(),
            recorded_at: self.timing.recorded_at.clone(),
            write,
        })
    }

    pub(crate) fn stream_id(&self, prefix: &str) -> Decoded<&str> {
        self.stream_id
            .as_deref()
            .and_then(|s| s.strip_prefix(prefix))
            .ok_or(DecodeError::WrongStream)
    }

    pub(crate) fn position(&self) -> Decoded<i64> {
        self.global_position
            .as_deref()
            .and_then(|v| v.parse().ok())
            .ok_or(DecodeError::InvalidPayload("globalPosition"))
    }
}

pub(crate) fn text<'a>(data: &'a Value, field: &'static str) -> Decoded<&'a str> {
    data[field]
        .as_str()
        .ok_or(DecodeError::InvalidPayload(field))
}

pub(crate) fn optional(data: &Value, field: &'static str) -> Decoded<Option<String>> {
    if data[field].is_null() {
        Ok(None)
    } else {
        text(data, field).map(|s| Some(s.into()))
    }
}

pub(crate) fn defaulted(data: &Value, field: &'static str, default: &str) -> Decoded<String> {
    Ok(optional(data, field)?.unwrap_or_else(|| default.into()))
}

pub(crate) fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
