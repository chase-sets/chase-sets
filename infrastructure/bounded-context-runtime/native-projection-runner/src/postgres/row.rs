//! A row as node-postgres's default type parsers render it, for handlers that
//! pass a row on (as a realtime patch value, for example) the way an
//! incumbent passed `result.rows[0]`.
use super::Error;
use chrono::{DateTime, Datelike, SecondsFormat, Utc};
use serde_json::{Map, Number, Value};
use tokio_postgres::Row;
use tokio_postgres::types::{Json, Type};

/// Each column by name in result order. A later column with the same name
/// replaces the earlier value, as it does on a node-postgres row object.
/// Types whose node-postgres rendering this does not reproduce are refused:
/// numeric, float4, timestamp and date among them. Cast them to text.
pub fn node_row(row: &Row) -> Result<Map<String, Value>, Error> {
    let mut out = Map::new();
    for (i, column) in row.columns().iter().enumerate() {
        out.insert(
            column.name().to_owned(),
            node_value(row, i, column.type_())?,
        );
    }
    Ok(out)
}

fn node_value(row: &Row, i: usize, ty: &Type) -> Result<Value, Error> {
    fn get<'a, T: tokio_postgres::types::FromSql<'a>>(
        row: &'a Row,
        i: usize,
    ) -> Result<Option<T>, Error> {
        row.try_get(i).map_err(|_| Error::State)
    }
    Ok(match *ty {
        Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME => {
            get::<&str>(row, i)?.map_or(Value::Null, |s| Value::String(s.to_owned()))
        }
        Type::BOOL => get::<bool>(row, i)?.map_or(Value::Null, Value::Bool),
        Type::INT2 => get::<i16>(row, i)?.map_or(Value::Null, |v| v.into()),
        Type::INT4 => get::<i32>(row, i)?.map_or(Value::Null, |v| v.into()),
        // node-postgres returns int8 as a decimal string.
        Type::INT8 => get::<i64>(row, i)?.map_or(Value::Null, |v| Value::String(v.to_string())),
        // parseFloat of PostgreSQL's shortest round-trip text is the same double.
        Type::FLOAT8 => get::<f64>(row, i)?.map_or(Value::Null, |v| {
            Number::from_f64(v).map_or(Value::Null, Value::Number)
        }),
        Type::JSON | Type::JSONB => get::<Json<Value>>(row, i)?.map_or(Value::Null, |v| v.0),
        Type::TIMESTAMPTZ => match get::<DateTime<Utc>>(row, i)? {
            None => Value::Null,
            Some(at) => Value::String(iso_millis(at).ok_or(Error::State)?),
        },
        Type::TEXT_ARRAY | Type::VARCHAR_ARRAY => match get::<Vec<Option<&str>>>(row, i)? {
            None => Value::Null,
            Some(items) => Value::Array(
                items
                    .into_iter()
                    .map(|s| s.map_or(Value::Null, |s| Value::String(s.to_owned())))
                    .collect(),
            ),
        },
        _ => return Err(Error::State),
    })
}

/// `Date.prototype.toISOString` of the `Date` node-postgres parses from the
/// server's text: whole milliseconds, the fraction truncated. Years before
/// 100 (which postgres-date and `Date` treat specially) and after 9999
/// (which toISOString writes with a sign) are refused.
pub fn iso_millis(at: DateTime<Utc>) -> Option<String> {
    (100..=9999)
        .contains(&at.year())
        .then(|| at.to_rfc3339_opts(SecondsFormat::Millis, true))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_whole_milliseconds_in_the_years_postgres_date_reads_plainly() {
        let at = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc);
        assert_eq!(
            iso_millis(at("2026-01-01T00:00:00.570999Z")).as_deref(),
            Some("2026-01-01T00:00:00.570Z")
        );
        assert_eq!(
            iso_millis(at("1969-12-31T23:59:59.999999Z")).as_deref(),
            Some("1969-12-31T23:59:59.999Z")
        );
        assert_eq!(iso_millis(at("0099-01-01T00:00:00Z")), None);
    }
}
