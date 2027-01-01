use super::{Error, Handler, HashMap, Reply};
use bytes::BytesMut;
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Map, Value, json};
use tokio_postgres::{
    Row, Statement,
    types::{Format, FromSql, IsNull, ToSql, Type, to_sql_checked},
};

type DriverError = Box<dyn std::error::Error + Sync + Send>;

// The backend already serializes JSONB binds, except for the direct object
// binds on create/fallback. Do not JSON-quote serialized documents again.
#[derive(Debug)]
struct TextParameter(String);

impl ToSql for TextParameter {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::JSONB | Type::NUMERIC)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        out.extend_from_slice(self.0.as_bytes());
        Ok(IsNull::No)
    }
    to_sql_checked!();
}

type Param<'a> = Box<dyn ToSql + Sync + 'a>;
fn bind<'a>(value: &'a Value, ty: &Type) -> Result<Param<'a>, Error> {
    Ok(match (ty, value) {
        (&Type::TEXT, Value::String(s)) => Box::new(s),
        (&Type::TEXT, Value::Null) => Box::new(None::<String>),
        (&Type::JSONB, Value::Null) => Box::new(None::<Value>),
        (&Type::JSONB, Value::String(s)) => Box::new(TextParameter(s.clone())),
        (&Type::JSONB, Value::Object(_)) => Box::new(value),
        (&Type::NUMERIC, Value::Number(n)) => Box::new(TextParameter(n.to_string())),
        (&Type::NUMERIC, Value::Null) => Box::new(None::<TextParameter>),
        (&Type::BOOL, Value::Bool(b)) => Box::new(b),
        (&Type::INT4, Value::Number(n)) => {
            let i = n.as_i64().ok_or(Error::State)?;
            Box::new(i32::try_from(i).map_err(|_| Error::State)?)
        }
        (&Type::INT8, Value::String(s)) => Box::new(s.parse::<i64>().map_err(|_| Error::State)?),
        (&Type::TIMESTAMPTZ, Value::String(s)) => {
            Box::new(s.parse::<DateTime<Utc>>().map_err(|_| Error::State)?)
        }
        (&Type::TEXT_ARRAY, Value::Array(items)) => Box::new(
            items
                .iter()
                .map(|item| match item {
                    Value::String(s) => Ok(Some(s.as_str())),
                    Value::Null => Ok(None),
                    _ => Err(Error::State),
                })
                .collect::<Result<Vec<_>, _>>()?,
        ),
        _ => return Err(Error::State),
    })
}

// The sole NUMERIC result is option.numeric_value. Keep the base-10000
// digits exact until the document builder performs its JS number conversion.
#[derive(Debug, PartialEq)]
struct Numeric(String);
impl FromSql<'_> for Numeric {
    fn accepts(ty: &Type) -> bool {
        *ty == Type::NUMERIC
    }
    fn from_sql(_: &Type, raw: &[u8]) -> Result<Self, DriverError> {
        use std::fmt::Write;
        let [a, b, c, d, sign, 0, _, _, digits @ ..] = raw else {
            return Err("invalid numeric header".into());
        };
        let count = u16::from_be_bytes([*a, *b]);
        let weight = i16::from_be_bytes([*c, *d]);
        if digits.len() != 2 * usize::from(count) || !matches!(*sign, 0 | 0x40) {
            return Err("expected finite numeric".into());
        }
        if count == 0 {
            return Ok(Self("0".into()));
        }
        let mut text = String::from(if *sign == 0 { "" } else { "-" });
        for &pair in digits.as_chunks::<2>().0 {
            let digit = u16::from_be_bytes(pair);
            if digit > 9999 {
                return Err("invalid numeric digit".into());
            }
            write!(text, "{digit:04}")?;
        }
        let exponent = 4 * (i32::from(weight) + 1 - i32::from(count));
        Ok(Self(format!("{text}e{exponent}")))
    }
}

fn decode(row: Row) -> Result<Value, Error> {
    let mut fields = Map::new();
    for (i, column) in row.columns().iter().enumerate() {
        let value = match *column.type_() {
            Type::TEXT => json!(
                row.try_get::<_, Option<String>>(i)
                    .map_err(|_| Error::State)?
            ),
            Type::JSONB => row
                .try_get::<_, Option<Value>>(i)
                .map_err(|_| Error::State)?
                .unwrap_or_default(),
            Type::BOOL => json!(row.try_get::<_, bool>(i).map_err(|_| Error::State)?),
            Type::INT4 => json!(row.try_get::<_, i32>(i).map_err(|_| Error::State)?),
            Type::NUMERIC => json!(
                row.try_get::<_, Option<Numeric>>(i)
                    .map_err(|_| Error::State)?
                    .map(|n| n.0)
            ),
            Type::TIMESTAMPTZ => {
                let at: DateTime<Utc> = row.try_get(i).map_err(|_| Error::State)?;
                Value::String(at.to_rfc3339_opts(SecondsFormat::Millis, true))
            }
            // The rebuild's advisory lock: a row with no value.
            Type::VOID => Value::Null,
            _ => return Err(Error::State),
        };
        if fields.insert(column.name().into(), value).is_some() {
            return Err(Error::State);
        }
    }
    Ok(Value::Object(fields))
}

/// The statement, prepared once for each fact, and its values as it takes them.
async fn bound<'p, 'v>(
    handler: &Handler<'_>,
    prepared: &'p mut HashMap<&'static str, Statement>,
    sql: &'static str,
    values: &'v [Value],
) -> Result<(&'p Statement, Vec<Param<'v>>), Error> {
    let statement = match prepared.entry(sql) {
        std::collections::hash_map::Entry::Vacant(slot) => slot.insert(handler.prepare(sql).await?),
        std::collections::hash_map::Entry::Occupied(slot) => slot.into_mut(),
    };
    if statement.params().len() != values.len() {
        return Err(Error::State);
    }
    let owned = values
        .iter()
        .zip(statement.params())
        .map(|(v, t)| bind(v, t))
        .collect::<Result<Vec<_>, _>>()?;
    Ok((statement, owned))
}

pub(super) async fn write(
    handler: &Handler<'_>,
    prepared: &mut HashMap<&'static str, Statement>,
    sql: &'static str,
    values: &[Value],
) -> Result<(), Error> {
    let (statement, owned) = bound(handler, prepared, sql, values).await?;
    let params: Vec<_> = owned.iter().map(Box::as_ref).collect();
    handler.write(statement, &params).await
}

pub(super) async fn query(
    handler: &Handler<'_>,
    prepared: &mut HashMap<&'static str, Statement>,
    sql: &'static str,
    values: &[Value],
) -> Result<Reply, Error> {
    let (statement, owned) = bound(handler, prepared, sql, values).await?;
    let params: Vec<_> = owned.iter().map(Box::as_ref).collect();
    if statement.columns().is_empty() {
        let count = handler.execute(statement, &params).await?;
        return Ok(Reply {
            rows: vec![],
            count: usize::try_from(count).map_err(|_| Error::State)?,
        });
    }
    let rows = handler.query(statement, &params).await?;
    Ok(Reply {
        count: rows.len(),
        rows: rows.into_iter().map(decode).collect::<Result<_, _>>()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_base_10000_without_rounding_each_digit() {
        let n =
            Numeric::from_sql(&Type::NUMERIC, &[0, 2, 0, 0, 0x40, 0, 0, 2, 0, 2, 19, 136]).unwrap();
        assert_eq!(n.0.parse::<f64>(), Ok(-2.5));
        assert!(Numeric::from_sql(&Type::NUMERIC, &[0, 0, 0, 0, 0xc0, 0, 0, 0]).is_err());
        assert!(Numeric::from_sql(&Type::NUMERIC, &[0, 1, 0, 0, 0, 0, 0, 0]).is_err());
    }

    #[test]
    fn binds_serialized_json_without_double_encoding_and_refuses_type_drift() {
        let input = json!(r#"{"values":"abc"}"#);
        let param = bind(&input, &Type::JSONB).unwrap();
        let mut out = BytesMut::new();
        assert!(matches!(param.encode_format(&Type::JSONB), Format::Text));
        param.to_sql_checked(&Type::JSONB, &mut out).unwrap();
        assert_eq!(&out[..], input.as_str().unwrap().as_bytes());
        assert!(bind(&json!(["a", 2]), &Type::TEXT_ARRAY).is_err());
        assert!(bind(&json!("2"), &Type::INT4).is_err());
        assert!(bind(&json!("9007199254740993"), &Type::INT8).is_ok());
    }
}
