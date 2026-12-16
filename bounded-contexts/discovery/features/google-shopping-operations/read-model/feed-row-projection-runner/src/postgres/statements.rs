use super::{Error, Handler, HashMap, Reply};
use bytes::BytesMut;
use serde_json::{Map, Value, json};
use tokio_postgres::{
    Row, Statement,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// A value the incumbent binds as a string: serialized JSON for a `::jsonb`
/// placeholder, or the fact's recorded time for a `::timestamptz` one. Sent in
/// text format, the server parses it exactly as it parses the incumbent's bind.
#[derive(Debug)]
struct TextParameter<'a>(&'a str);

impl ToSql for TextParameter<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::JSONB | Type::TIMESTAMPTZ)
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

/// Binds a planned value to the type the server inferred for its placeholder.
/// Any other pairing is a plan the incumbent never issued.
fn bind<'a>(value: &'a Value, ty: &Type) -> Result<Param<'a>, Error> {
    Ok(match (ty, value) {
        (&Type::TEXT, Value::String(s)) => Box::new(s.as_str()),
        (&Type::TEXT, Value::Null) => Box::new(None::<&str>),
        (&Type::JSONB | &Type::TIMESTAMPTZ, Value::String(s)) => Box::new(TextParameter(s)),
        (&Type::INT4, Value::Number(n)) => {
            let i = n.as_i64().ok_or(Error::State)?;
            Box::new(i32::try_from(i).map_err(|_| Error::State)?)
        }
        _ => return Err(Error::State),
    })
}

/// The fact columns as node-postgres returns them: text, parsed JSONB and int4.
/// SQL NULL is JSON null, as it is for the incumbent.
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
            Type::INT4 => json!(row.try_get::<_, Option<i32>>(i).map_err(|_| Error::State)?),
            _ => return Err(Error::State),
        };
        if fields.insert(column.name().into(), value).is_some() {
            return Err(Error::State);
        }
    }
    Ok(Value::Object(fields))
}

pub(super) async fn query(
    handler: &Handler<'_>,
    prepared: &mut HashMap<&'static str, Statement>,
    sql: &'static str,
    values: &[Value],
) -> Result<Reply, Error> {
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
    let params: Vec<_> = owned.iter().map(Box::as_ref).collect();
    if statement.columns().is_empty() {
        handler.execute(statement, &params).await?;
        return Ok(Reply::default());
    }
    let rows = handler.query(statement, &params).await?;
    Ok(Reply {
        rows: rows.into_iter().map(decode).collect::<Result<_, _>>()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_only_the_pairings_the_incumbent_issues() {
        for (value, ty) in [
            (json!("a"), Type::TEXT),
            (json!(null), Type::TEXT),
            (json!("[\"catalog\"]"), Type::JSONB),
            (json!("2026-01-01T00:00:00.001Z"), Type::TIMESTAMPTZ),
            (json!(30_000), Type::INT4),
        ] {
            assert!(bind(&value, &ty).is_ok(), "{value} {ty}");
        }
        for (value, ty) in [
            (json!("3"), Type::INT4),
            (json!(2.5), Type::INT4),
            (json!(i64::from(i32::MAX) + 1), Type::INT4),
            (json!(3), Type::TEXT),
            (json!({"a": 1}), Type::JSONB),
            (json!(null), Type::JSONB),
            (json!(null), Type::TIMESTAMPTZ),
            (json!("a"), Type::NUMERIC),
        ] {
            assert_eq!(bind(&value, &ty).err(), Some(Error::State), "{value} {ty}");
        }
    }

    #[test]
    fn sends_serialized_json_and_times_as_the_incumbent_text() {
        for (text, ty) in [
            (r#"{"values":"abc"}"#, Type::JSONB),
            ("2026-01-01T00:00:00.001Z", Type::TIMESTAMPTZ),
        ] {
            let mut out = BytesMut::new();
            let param = TextParameter(text);
            assert!(matches!(param.encode_format(&ty), Format::Text));
            param.to_sql_checked(&ty, &mut out).unwrap();
            assert_eq!(&out[..], text.as_bytes());
        }
        assert!(!TextParameter::accepts(&Type::TEXT));
    }
}
