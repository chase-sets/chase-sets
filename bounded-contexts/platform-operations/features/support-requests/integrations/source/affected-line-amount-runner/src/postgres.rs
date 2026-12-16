use crate::{ORDERING, ORDERING_ORDER, PAYMENTS, PAYMENTS_ORDER};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error, GroupApplied, MemberPass,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{self, Handler, Projection},
};
use serde_json::Value;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// The incumbent's statements, verbatim.
const DELETE_LINES: &str = "DELETE FROM support_order_affected_line_amounts WHERE order_id = $1";
const UPSERT_PRICED_LINE: &str = "INSERT INTO support_order_affected_line_amounts (
             order_id,
             line_id,
             amount,
             currency_code,
             updated_at
           )
           SELECT $1, $2, $3, currency_code, now()
           FROM support_order_payment_currencies
           WHERE order_id = $1
           ON CONFLICT (order_id, line_id) DO UPDATE
           SET amount = EXCLUDED.amount,
               currency_code = EXCLUDED.currency_code,
               updated_at = EXCLUDED.updated_at";
const INSERT_UNPRICED_LINE: &str = "INSERT INTO support_order_affected_line_amounts (
             order_id,
             line_id,
             amount,
             currency_code,
             updated_at
           )
           SELECT $1, $2, $3, NULL, now()
           WHERE NOT EXISTS (
             SELECT 1
             FROM support_order_affected_line_amounts
             WHERE order_id = $1 AND line_id = $2
           )";
const UPSERT_CURRENCY: &str = "INSERT INTO support_order_payment_currencies (order_id, currency_code, updated_at)
           VALUES ($1, $2, now())
           ON CONFLICT (order_id) DO UPDATE
           SET currency_code = EXCLUDED.currency_code,
               updated_at = EXCLUDED.updated_at";
const PRICE_LINES: &str = "UPDATE support_order_affected_line_amounts
           SET currency_code = $2,
               updated_at = now()
           WHERE order_id = $1";

/// Ordering, then Payments, under the group lease: each from its own source
/// endpoint, in that order. None means contention. The result is returned only
/// once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    ordering: Endpoint<'_>,
    payments: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Lines, Currencies),
        &[ordering, payments],
        target,
        control,
        owner,
    )
    .await
}

/// A value bound as node-postgres binds it: in text format, with null and
/// undefined as SQL NULL, for the types the server infers for these
/// statements' placeholders.
enum Bind {
    Null,
    Text(String),
}
impl std::fmt::Debug for Bind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Bind")
    }
}
impl ToSql for Bind {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::NUMERIC)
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

/// node-postgres's `prepareValue` for a value read from a JSON payload: a
/// missing or null value is NULL, a string itself, and a number or boolean
/// its JavaScript `toString`. Objects and arrays (JSON text and array
/// literals) are not ported: the group stalls without writing.
fn bind(value: Option<&Value>) -> Result<Bind, Error> {
    Ok(match value {
        None | Some(Value::Null) => Bind::Null,
        Some(Value::String(s)) => Bind::Text(s.clone()),
        Some(Value::Bool(b)) => Bind::Text(b.to_string()),
        Some(n @ Value::Number(_)) => Bind::Text(js::stringify(n)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Error::State),
    })
}

/// A property read: `undefined` on any non-nullish value without it, and a
/// TypeError (a rejection, as the incumbent's poisons the stream) on null or
/// undefined.
fn property<'v>(value: Option<&'v Value>, key: &str) -> Result<Option<&'v Value>, Error> {
    match value {
        None | Some(Value::Null) => Err(Error::Handler),
        Some(Value::Object(fields)) => Ok(fields.get(key)),
        Some(_) => Ok(None),
    }
}

/// `for ... of` over a payload value: an array's items. A string iterates its
/// characters, which this port does not do (the group stalls); anything else
/// throws a TypeError, which poisons the stream as the incumbent's does.
fn iterate(value: Option<&Value>) -> Result<&[Value], Error> {
    match value {
        Some(Value::Array(items)) => Ok(items),
        Some(Value::String(_)) => Err(Error::State),
        _ => Err(Error::Handler),
    }
}

/// Runs one incumbent statement. Its placeholders must be the types PostgreSQL
/// inferred when the incumbent bound the same values.
async fn run(handler: &Handler<'_>, sql: &'static str, types: &[Type], binds: &[&Bind]) -> Result<(), Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != types || types.len() != binds.len() {
        return Err(Error::State);
    }
    let params: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| *b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &params).await.map(drop)
}

struct Lines;
impl Projection for Lines {
    const REPLAY: Replay = ORDERING;
    const ORDER: u32 = ORDERING_ORDER;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let data = Some(&row.payload);
        let order = bind(property(data, "orderId")?)?;
        run(handler, DELETE_LINES, &[Type::TEXT], &[&order]).await?;
        // In the incumbent's order: the delete, then each item read as it is
        // written. A throw rolls the fact's transaction back.
        for item in iterate(property(data, "lineItems")?)? {
            let item = Some(item);
            let line = &bind(property(item, "lineId")?)?;
            let amount = &bind(property(item, "amount")?)?;
            run(
                handler,
                UPSERT_PRICED_LINE,
                &[Type::TEXT, Type::TEXT, Type::NUMERIC],
                &[&order, line, amount],
            )
            .await?;
            run(
                handler,
                INSERT_UNPRICED_LINE,
                &[Type::TEXT, Type::TEXT, Type::NUMERIC],
                &[&order, line, amount],
            )
            .await?;
        }
        Ok(())
    }
}

struct Currencies;
impl Projection for Currencies {
    const REPLAY: Replay = PAYMENTS;
    const ORDER: u32 = PAYMENTS_ORDER;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let data = Some(&row.payload);
        // `currencyCode.trim()` throws unless it is a string.
        let currency = match property(data, "currencyCode")? {
            Some(Value::String(code)) => Bind::Text(js::trim(code).to_lowercase()),
            _ => return Err(Error::Handler),
        };
        // Each order id binds at its own statements, so an earlier item's
        // refusal quarantines before a later unported shape is read.
        for order in iterate(property(data, "orderIds")?)? {
            let order = &bind(Some(order))?;
            run(handler, UPSERT_CURRENCY, &[Type::TEXT, Type::TEXT], &[order, &currency]).await?;
            run(handler, PRICE_LINES, &[Type::TEXT, Type::TEXT], &[order, &currency]).await?;
        }
        Ok(())
    }
}
