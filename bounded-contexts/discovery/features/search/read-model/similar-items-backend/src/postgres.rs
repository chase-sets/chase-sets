use crate::{ReadError, Select, SimilarRead};
use chase_sets_managed_postgres::{ConnectionError, ManagedClient, connect};
use serde_json::Value;
use tokio_postgres::{
    Row,
    types::{FromSql, Type},
};

pub struct NativeSimilarReader(ManagedClient);
impl NativeSimilarReader {
    pub async fn open(
        target: &str,
    ) -> Result<
        (
            Self,
            impl Future<Output = Result<(), ConnectionError>> + Send + 'static + use<>,
        ),
        ConnectionError,
    > {
        let (client, driver) = connect(target).await?;
        Ok((Self(client), driver))
    }
}
impl SimilarRead for NativeSimilarReader {
    async fn rows(&self, stmt: Select<'_>) -> Result<Vec<Value>, ReadError> {
        let sql = stmt.sql();
        let db = self.0.client();
        // Declare parameter 1 as TEXT: PostgreSQL, not the driver, applies the halfvec input cast.
        let rows = match stmt {
            Select::Source(key) => db.query(sql, &[&key]).await,
            Select::Semantic {
                embedding,
                id,
                slugs,
                names,
                candidates,
            } => {
                db.query_typed(
                    sql,
                    &[
                        (&embedding, Type::TEXT),
                        (&id, Type::TEXT),
                        (&slugs, Type::TEXT_ARRAY),
                        (&names, Type::TEXT_ARRAY),
                        (&candidates, Type::INT8),
                    ],
                )
                .await
            }
            Select::Category {
                id,
                slugs,
                names,
                limit,
            } => db.query(sql, &[&id, &slugs, &names, &limit]).await,
        }
        .map_err(|_| ReadError::Query)?;
        rows.iter().map(object).collect()
    }
}
struct Raw<'a>(&'a [u8]);
impl<'a> FromSql<'a> for Raw<'a> {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        Ok(Self(raw))
    }
    fn accepts(_: &Type) -> bool {
        true
    }
}
fn object(row: &Row) -> Result<Value, ReadError> {
    let mut fields = serde_json::Map::new();
    for (i, col) in row.columns().iter().enumerate() {
        let ty = col.type_();
        if !matches!(*ty, Type::TEXT | Type::JSONB | Type::FLOAT8 | Type::BOOL) {
            return Err(ReadError::Invalid);
        }
        let raw: Option<Raw<'_>> = row.try_get(i).map_err(|_| ReadError::Invalid)?;
        let value = match raw {
            None => Value::Null,
            Some(Raw(bytes)) => match *ty {
                Type::TEXT => {
                    Value::String(String::from_sql(ty, bytes).map_err(|_| ReadError::Invalid)?)
                }
                Type::JSONB => match bytes.split_first() {
                    Some((1, text)) => {
                        serde_json::from_slice(text).map_err(|_| ReadError::Invalid)?
                    }
                    _ => return Err(ReadError::Invalid),
                },
                Type::FLOAT8 => serde_json::Number::from_f64(
                    f64::from_sql(ty, bytes).map_err(|_| ReadError::Invalid)?,
                )
                .map(Value::Number)
                .ok_or(ReadError::Invalid)?,
                Type::BOOL => {
                    Value::Bool(bool::from_sql(ty, bytes).map_err(|_| ReadError::Invalid)?)
                }
                _ => return Err(ReadError::Invalid),
            },
        };
        if fields.insert(col.name().to_owned(), value).is_some() {
            return Err(ReadError::Invalid);
        }
    }
    Ok(Value::Object(fields))
}
