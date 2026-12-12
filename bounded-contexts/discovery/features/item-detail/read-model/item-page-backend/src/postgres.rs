//! Discovery's public item-page read over the verified managed connector.
//! It executes only the fixed statements defined by this crate and returns
//! rows in the shape node-postgres gives the incumbent reader.

use std::cmp::Ordering;

pub use chase_sets_managed_postgres::ConnectionError as NativeConnectError;
use chase_sets_managed_postgres::{ManagedClient, connect};
use serde_json::{Map, Number, Value};
use tokio_postgres::Row;
use tokio_postgres::types::{FromSql, Kind, Type};

use crate::ItemPageRead;
use crate::ItemPageSelect;
use crate::reply::{ItemPageReadError, ItemPageResponse, read_public_item_page};

/// The window statements expose one private ordering column as bigint. The
/// incumbent orders by the same instant through a JavaScript Date; the reader
/// passes it on as a number, never as text, and refuses values outside the
/// JavaScript Date range.
const RANK_COLUMN: &str = "rank_created_at_ms";
const MAX_DATE_MS: i64 = 8_640_000_000_000_000;

/// A serving process gets the Discovery read, not the underlying SQL client.
pub struct NativeItemPageReader {
    client: ManagedClient,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeReadError {
    Query,
    Row,
}

impl NativeItemPageReader {
    pub fn new(client: ManagedClient) -> Self {
        Self { client }
    }

    /// Use the verified connector and return only the Discovery capability.
    /// The serving process must poll the driver and own connection recovery.
    pub async fn open(
        target: &str,
    ) -> Result<
        (
            Self,
            impl Future<Output = Result<(), NativeConnectError>> + Send + 'static + use<>,
        ),
        NativeConnectError,
    > {
        let (client, driver) = connect(target).await?;
        Ok((Self::new(client), driver))
    }

    /// The host supplies the incumbent-compatible collation.
    pub async fn read(
        &self,
        reference: &str,
        collate: impl Fn(&str, &str) -> Ordering,
    ) -> Result<ItemPageResponse, ItemPageReadError<NativeReadError>> {
        read_public_item_page(self, reference, collate).await
    }
}

impl ItemPageRead for NativeItemPageReader {
    type Error = NativeReadError;

    async fn rows(&self, statement: ItemPageSelect<'_>) -> Result<Vec<Value>, Self::Error> {
        let [key] = statement.params();
        self.client
            .client()
            .query(statement.sql(), &[&key])
            .await
            .map_err(|_| NativeReadError::Query)?
            .iter()
            .map(row_object)
            .collect()
    }
}

fn row_object(row: &Row) -> Result<Value, NativeReadError> {
    let mut object = Map::new();
    for (index, column) in row.columns().iter().enumerate() {
        let raw: Raw<'_> = row.try_get(index).map_err(|_| NativeReadError::Row)?;
        let value = match raw.0 {
            None => Value::Null,
            Some(bytes) => cell(column.type_(), column.name(), bytes)?,
        };
        if object.insert(column.name().to_owned(), value).is_some() {
            return Err(NativeReadError::Row);
        }
    }
    Ok(Value::Object(object))
}

/// Decode one non-null value the way node-postgres' default parsers do for
/// the types these statements return. Any other type is refused rather than
/// guessed.
fn cell(ty: &Type, column: &str, bytes: &[u8]) -> Result<Value, NativeReadError> {
    fn decode<'a, T: FromSql<'a>>(ty: &Type, bytes: &'a [u8]) -> Result<T, NativeReadError> {
        T::from_sql(ty, bytes).map_err(|_| NativeReadError::Row)
    }
    if let Kind::Domain(base) = ty.kind() {
        return cell(base, column, bytes);
    }
    if matches!(ty.kind(), Kind::Enum(_)) || ty.name() == "citext" {
        return std::str::from_utf8(bytes)
            .map(|text| Value::String(text.to_owned()))
            .map_err(|_| NativeReadError::Row);
    }
    Ok(match *ty {
        Type::BOOL => Value::Bool(decode(ty, bytes)?),
        Type::INT2 => Value::from(decode::<i16>(ty, bytes)?),
        Type::INT4 => Value::from(decode::<i32>(ty, bytes)?),
        Type::INT8 => {
            let value = decode::<i64>(ty, bytes)?;
            if column == RANK_COLUMN {
                if value.unsigned_abs() > MAX_DATE_MS.unsigned_abs() {
                    return Err(NativeReadError::Row);
                }
                Value::from(value)
            } else {
                // node-postgres returns bigint as text.
                Value::String(value.to_string())
            }
        }
        Type::FLOAT4 => float(f64::from(decode::<f32>(ty, bytes)?)),
        Type::FLOAT8 => float(decode::<f64>(ty, bytes)?),
        Type::TEXT | Type::VARCHAR | Type::BPCHAR | Type::NAME => {
            Value::String(decode::<String>(ty, bytes)?)
        }
        Type::JSON => json(bytes)?,
        Type::JSONB => match bytes.split_first() {
            Some((1, text)) => json(text)?,
            _ => return Err(NativeReadError::Row),
        },
        Type::TEXT_ARRAY | Type::VARCHAR_ARRAY => Value::Array(
            decode::<Vec<Option<String>>>(ty, bytes)?
                .into_iter()
                .map(|item| item.map_or(Value::Null, Value::String))
                .collect(),
        ),
        _ => return Err(NativeReadError::Row),
    })
}

/// JSON.stringify writes a non-finite number as null.
fn float(value: f64) -> Value {
    Number::from_f64(value).map_or(Value::Null, Value::Number)
}

fn json(text: &[u8]) -> Result<Value, NativeReadError> {
    serde_json::from_slice(text).map_err(|_| NativeReadError::Row)
}

/// The undecoded wire value of any column, so each type is chosen above.
struct Raw<'a>(Option<&'a [u8]>);

impl<'a> FromSql<'a> for Raw<'a> {
    fn from_sql(
        _: &Type,
        raw: &'a [u8],
    ) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(Self(Some(raw)))
    }

    fn from_sql_null(_: &Type) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(Self(None))
    }

    fn accepts(_: &Type) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decodes_the_node_postgres_shapes_and_refuses_other_types() {
        assert_eq!(cell(&Type::BOOL, "x", &[1]), Ok(json!(true)));
        assert_eq!(cell(&Type::INT4, "x", &7_i32.to_be_bytes()), Ok(json!(7)));
        assert_eq!(cell(&Type::INT8, "x", &7_i64.to_be_bytes()), Ok(json!("7")));
        assert_eq!(
            cell(&Type::INT8, RANK_COLUMN, &(-1_i64).to_be_bytes()),
            Ok(json!(-1))
        );
        assert_eq!(
            cell(&Type::INT8, RANK_COLUMN, &(MAX_DATE_MS + 1).to_be_bytes()),
            Err(NativeReadError::Row)
        );
        assert_eq!(cell(&Type::TEXT, "x", b"caf\xc3\xa9"), Ok(json!("caf\u{e9}")));
        assert_eq!(cell(&Type::JSONB, "x", b"\x01{\"a\":[1]}"), Ok(json!({"a": [1]})));
        assert_eq!(cell(&Type::JSONB, "x", b"\x02{}"), Err(NativeReadError::Row));
        assert_eq!(cell(&Type::JSON, "x", b"null"), Ok(Value::Null));
        assert_eq!(cell(&Type::FLOAT8, "x", &f64::NAN.to_be_bytes()), Ok(Value::Null));
        assert_eq!(cell(&Type::NUMERIC, "x", &[0; 8]), Err(NativeReadError::Row));
        assert_eq!(cell(&Type::TIMESTAMPTZ, "x", &[0; 8]), Err(NativeReadError::Row));
    }
}