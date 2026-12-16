//! Values as node-postgres binds them: every parameter in text format, null
//! and undefined as SQL NULL, so the server parses each with the same input
//! function the incumbent's binds reached.
use bytes::BytesMut;
use chase_sets_projection_runner::{
    Fact, js,
    postgres::{Error, Handler},
};
use serde_json::Value;
use tokio_postgres::Row;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

#[derive(Clone)]
pub enum Bind {
    Null,
    Text(String),
}

impl std::fmt::Debug for Bind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Bind")
    }
}

impl ToSql for Bind {
    /// node-postgres sends every value as text and lets the server infer the
    /// placeholder's type, so any inferred type parses the same text.
    fn accepts(_: &Type) -> bool {
        true
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match self {
            Self::Null => IsNull::Yes,
            Self::Text(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

impl Bind {
    pub fn text(s: &str) -> Self {
        Self::Text(s.to_owned())
    }

    /// A JavaScript integer's `toString`.
    pub fn int(n: i64) -> Self {
        Self::Text(n.to_string())
    }

    pub fn bool(b: bool) -> Self {
        Self::Text(b.to_string())
    }

    /// node-postgres's `prepareValue` for a value read from a payload: null
    /// and undefined are NULL, a string itself, a number or boolean its
    /// `toString`, an object its `JSON.stringify` and an array the array
    /// literal `arrayString` writes.
    pub fn value(value: Option<&Value>) -> Result<Self, Error> {
        Ok(match value {
            None | Some(Value::Null) => Self::Null,
            Some(Value::String(s)) => Self::Text(s.clone()),
            Some(Value::Bool(b)) => Self::bool(*b),
            Some(n @ (Value::Number(_) | Value::Object(_))) => Self::Text(js::stringify(n)),
            Some(Value::Array(items)) => Self::Text(array_string(items)),
        })
    }

    /// `JSON.stringify` of a value for a placeholder the incumbent casts to
    /// `jsonb` (upsertRow's `prepareColumnValue`): JSON null is the text
    /// `null`, and only undefined binds SQL NULL.
    pub fn json(value: Option<&Value>) -> Self {
        value.map_or(Self::Null, |v| Self::Text(js::stringify(v)))
    }
}

/// node-postgres's `arrayString`: NULL for null, a nested array in braces, and
/// any other element its `prepareValue` text, quoted with backslash escapes.
fn array_string(items: &[Value]) -> String {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            Value::Null => out.push_str("NULL"),
            Value::Array(nested) => out.push_str(&array_string(nested)),
            Value::String(s) => escape_element(s, &mut out),
            Value::Bool(b) => escape_element(&b.to_string(), &mut out),
            other => escape_element(&js::stringify(other), &mut out),
        }
    }
    out.push('}');
    out
}

fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}

fn params(binds: &[Bind]) -> Vec<&(dyn ToSql + Sync)> {
    binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect()
}

async fn statement(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Bind],
) -> Result<tokio_postgres::Statement, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params().len() != binds.len() {
        return Err(Error::State);
    }
    Ok(stmt)
}

/// Runs one incumbent statement; the affected row count.
pub async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Bind],
) -> Result<u64, Error> {
    let stmt = statement(handler, sql, binds).await?;
    handler.execute(&stmt, &params(binds)).await
}

/// Runs one incumbent statement; its rows.
pub async fn query(
    handler: &Handler<'_>,
    sql: &'static str,
    binds: &[Bind],
) -> Result<Vec<Row>, Error> {
    let stmt = statement(handler, sql, binds).await?;
    handler.query(&stmt, &params(binds)).await
}

/// The first row's text column, as `result.rows[0]?.column`.
pub fn first_text(rows: &[Row], column: usize) -> Result<Option<String>, Error> {
    rows.first()
        .map(|row| {
            row.try_get::<_, Option<String>>(column)
                .map_err(|_| Error::State)
        })
        .transpose()
        .map(Option::flatten)
}

/// Each row's text column; a NULL id is the incumbent's non-string throw.
pub fn ids(rows: &[Row]) -> Result<Vec<String>, Error> {
    rows.iter()
        .map(|row| {
            row.try_get::<_, Option<String>>(0)
                .map_err(|_| Error::State)?
                .ok_or(Error::Handler)
        })
        .collect()
}

/// A property read on the payload: `undefined` when absent, and a TypeError
/// (a rejection that quarantines, as the incumbent's does) on a null payload.
pub fn field<'v>(data: &'v Value, key: &str) -> Result<Option<&'v Value>, Error> {
    match data {
        Value::Null => Err(Error::Handler),
        Value::Object(fields) => Ok(fields.get(key)),
        _ => Ok(None),
    }
}

/// A payload value the incumbent uses as a string (slug parts, topic ids,
/// patch ids). Anything else may be coerced there, which this port does not
/// reproduce: the group stalls.
pub fn string(value: Option<&Value>) -> Result<&str, Error> {
    match value {
        Some(Value::String(s)) => Ok(s),
        _ => Err(Error::State),
    }
}

/// A slug part: `parts.filter(Boolean)` keeps a non-empty string; null and
/// undefined drop out. Other values are coerced there and stall here.
pub fn part(value: Option<&Value>) -> Result<Option<&str>, Error> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        _ => Err(Error::State),
    }
}

/// `extractIdFromStreamId`, which throws a plain Error on another prefix.
pub fn stream_id<'f>(row: &'f Fact, prefix: &str) -> Result<&'f str, Error> {
    row.stream.strip_prefix(prefix).ok_or(Error::Handler)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// node-postgres 8.20's `prepareValue` of the same arrays.
    #[test]
    fn writes_arrays_as_node_postgres_does() {
        for (items, expected) in [
            (json!([]), r#"{}"#),
            (
                json!(["a", "b\"c", "d\\e", null]),
                r#"{"a","b\"c","d\\e",NULL}"#,
            ),
            (
                json!([1.5, 1e21, -0.0, true, false]),
                r#"{"1.5","1e+21","0","true","false"}"#,
            ),
            (json!([[1, 2], ["x", null]]), r#"{{"1","2"},{"x",NULL}}"#),
            (
                json!([{ "a": 1 }, ["n", { "b": [1] }]]),
                r#"{"{\"a\":1}",{"n","{\"b\":[1]}"}}"#,
            ),
        ] {
            assert_eq!(array_string(items.as_array().unwrap()), expected, "{items}");
        }
    }
}
