use serde::Deserialize;
use serde_json::Value;

use crate::{Plan, Write, contents, items, structures};

#[derive(Debug, Deserialize)]
#[serde(try_from = "Value")]
pub struct CatalogTransportEvent {
    pub(crate) event_type: String,
    stream_id: Option<String>,
    pub(crate) data: Value,
    global_position: Option<String>,
    recorded_at: String,
}

// Derived struct deserialization also accepts positional sequences. The
// incumbent only reads named properties, including on the nested timing.
impl TryFrom<Value> for CatalogTransportEvent {
    type Error = &'static str;

    fn try_from(mut event: Value) -> Result<Self, Self::Error> {
        let fields = event.as_object_mut().ok_or("expected event object")?;
        let timing = fields
            .get("timing")
            .and_then(Value::as_object)
            .ok_or("expected timing object")?;
        let recorded_at = timing
            .get("recordedAt")
            .and_then(Value::as_str)
            .ok_or("expected recordedAt string")?
            .to_owned();
        let string = |key: &str| fields.get(key).and_then(Value::as_str).map(str::to_owned);
        Ok(Self {
            event_type: string("type").ok_or("expected event type string")?,
            stream_id: string("streamId"),
            global_position: string("globalPosition"),
            data: fields.remove("data").ok_or("missing event data")?,
            recorded_at,
        })
    }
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
            recorded_at: self.recorded_at.clone(),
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
