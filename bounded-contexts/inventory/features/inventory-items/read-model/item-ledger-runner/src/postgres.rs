use crate::{
    Bind, HOLD, Hold, INSERT, LEDGER_HOLD, OWNED_TABLES, Plan, REPLAY, STREAM_PREFIXES, TRUNCATE,
    actor, bind, fallback, plan,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, row::node_row},
    recovery::Reset,
};
use serde_json::Value;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ItemLedger, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ItemLedger, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ItemLedger, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ItemLedger, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ | Type::INT4 | Type::INT8 | Type::NUMERIC
        )
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

struct ItemLedger;
impl Projection for ItemLedger {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // Each refusal is a row the incumbent either stalls on itself (a
        // non-object payload) or applies in a form this port does not build
        // (an array or object bind): stall the group rather than quarantine
        // its stream.
        let planned = match plan(row, None).map_err(|_| Error::State)? {
            Plan::Skip => return Ok(()),
            Plan::Insert(values) => values,
            Plan::Lookup(id) => {
                let Some(hold) = find_hold(handler, row, &id).await? else {
                    return Ok(());
                };
                match plan(row, Some(&hold)).map_err(|_| Error::State)? {
                    Plan::Insert(values) => values,
                    Plan::Skip | Plan::Lookup(_) => return Err(Error::State),
                }
            }
        };
        // The stored audit, read only when the insert binds from it.
        let audit = if planned.iter().any(|b| !matches!(b, Bind::Text(_))) {
            Some(handler.source_audit().await?)
        } else {
            None
        };
        let values: Vec<Option<String>> = planned
            .into_iter()
            .map(|b| match (b, &audit) {
                (Bind::Text(value), _) => Ok(value),
                (Bind::Actor, Some(a)) => Ok(Some(actor(&a.performed_by_user_id).to_owned())),
                (Bind::Account, Some(a)) => Ok(Some(a.for_account_id.clone())),
                _ => Err(Error::State),
            })
            .collect::<Result<_, _>>()?;
        let stmt = handler.prepare(INSERT).await?;
        if stmt.params().len() != values.len() || !stmt.params().iter().all(TextBind::accepts) {
            return Err(Error::State);
        }
        let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
        let refs: Vec<&(dyn ToSql + Sync)> =
            binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
        handler.execute(&stmt, &refs).await?;
        Ok(())
    }
}

/// `findHoldForLifecycleEvent`, in the target transaction: the stream's
/// latest placement in the ledger when it carries a quantity and a truthy
/// purpose, else the hold projection's row, else the payload. Rows are read
/// as node-postgres renders them.
async fn find_hold(handler: &Handler<'_>, row: &Fact, id: &str) -> Result<Option<Hold>, Error> {
    let text = |v: Option<&Value>| bind(v, "hold").map_err(|_| Error::State);
    let stmt = handler.prepare(LEDGER_HOLD).await?;
    if stmt.params() != [Type::TEXT] {
        return Err(Error::State);
    }
    if let Some(placed) = handler.query(&stmt, &[&row.stream]).await?.first() {
        let placed = node_row(placed)?;
        let purposeful = placed
            .get("purpose")
            .is_some_and(|p| matches!(p, Value::String(s) if !s.is_empty()));
        if purposeful && placed.get("hold_quantity").is_some_and(|q| !q.is_null()) {
            return Ok(Some(Hold {
                account_id: text(placed.get("account_id"))?,
                item_id: text(placed.get("item_id"))?,
                quantity: text(placed.get("hold_quantity"))?,
                purpose: text(placed.get("purpose"))?,
                source_ref: placed.get("source_ref").cloned().unwrap_or(Value::Null),
            }));
        }
    }
    let stmt = handler.prepare(HOLD).await?;
    if stmt.params() != [Type::TEXT] {
        return Err(Error::State);
    }
    if let Some(held) = handler.query(&stmt, &[&id]).await?.first() {
        let held = node_row(held)?;
        return Ok(Some(Hold {
            account_id: text(held.get("account_id"))?,
            item_id: text(held.get("item_id"))?,
            quantity: text(held.get("quantity"))?,
            purpose: text(held.get("purpose"))?,
            source_ref: held.get("source_ref").cloned().unwrap_or(Value::Null),
        }));
    }
    fallback(row).map_err(|_| Error::State)
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("[]"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"[]");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(!TextBind::accepts(&Type::BOOL));
        assert!(TextBind::accepts(&Type::NUMERIC));
    }
}
