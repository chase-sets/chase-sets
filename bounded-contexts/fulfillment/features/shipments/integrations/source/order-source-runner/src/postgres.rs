use crate::{
    LINES_SQL, ORDER_SQL, REPLAY, SHIPMENT_SQL, SHIPMENTS_SQL, Signal, Statement, Stop, bind,
    creation, plan,
    shipment::{self, Cancel, Shipment},
    text,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        append::{Context, Decided},
        row::node_row,
    },
    recovery::Reset,
};
use serde_json::Value;
use tokio_postgres::{
    Row,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(OrderSources, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(OrderSources, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(OrderSources, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(OrderSources, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ, Type::INT4].contains(ty)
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

/// A throw in the incumbent quarantines the stream on both sides, and a
/// reserved shipment is transient on both. A fact the incumbent reads and this
/// port does not stalls the group instead.
pub fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Busy => Error::Database,
        Stop::Data | Stop::Coercion | Stop::Time => Error::State,
    }
}

/// Public so the host's registry reads that this group signals.
pub struct OrderSources;
impl Projection for OrderSources {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, and a shipment that is already there or cancelled appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handlers also append, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        for statement in &planned.statements {
            run(handler, statement).await?;
        }
        match planned.signal {
            None => Ok(()),
            Some(Signal::Ready { order, at }) => create(handler, &row.id, order, at).await,
            Some(Signal::Cancelled(signal)) => cancel(handler, &signal).await,
        }
    }
}

/// `createShipmentForReadyOrder`: at most one shipment for the order.
async fn create(
    handler: &mut Handler<'_>,
    event: &str,
    order: Option<&Value>,
    at: Option<&Value>,
) -> Result<(), Error> {
    let id = shipment::source_id(event, &text(order).map_err(stopped)?);
    let stream = shipment::stream(&id);
    let history = handler.target_stream(&stream).await?;
    let context = handler.source_context().await?;
    if !history.is_empty() {
        let shipment = Shipment::fold(&history).map_err(stopped)?;
        one_tenant(handler, &context, &stream, &history).await?;
        return shipment.belongs_to(order).map_err(stopped);
    }
    if has_shipment(handler, order).await? {
        return Ok(());
    }
    let values = vec![bind(order).map_err(stopped)?];
    let sources = Statement {
        sql: ORDER_SQL,
        values: values.clone(),
    };
    let rows = run(handler, &sources).await?;
    let Some(row) = rows.first() else {
        return Ok(());
    };
    let source = node_row(row)?;
    if source.get("status").and_then(Value::as_str) != Some("ready-for-fulfillment") {
        return Ok(());
    }
    let sql = LINES_SQL;
    let mut lines = Vec::new();
    for row in run(handler, &Statement { sql, values }).await? {
        lines.push((handler.mint("spl").await?, node_row(&row)?));
    }
    let payload = creation::payload(&id, &source, &lines, at).map_err(stopped)?;
    let event = Decided {
        kind: shipment::CREATED,
        payload,
    };
    handler.append(&context, &stream, 0, &[event]).await
}

/// `cancelShipmentForCancelledOrder`: each of the order's shipments is cancelled,
/// or keeps a conflict for its seller once it is being packed or grouped. One that
/// cannot be decided takes back what the fact did to the others.
pub async fn cancel(handler: &mut Handler<'_>, signal: &Cancel<'_>) -> Result<(), Error> {
    for id in shipments(handler, signal.order).await? {
        cancel_one(handler, &shipment::stream(&id), signal).await?;
    }
    Ok(())
}

async fn cancel_one(
    handler: &mut Handler<'_>,
    stream: &str,
    signal: &Cancel<'_>,
) -> Result<(), Error> {
    let history = handler.target_stream(stream).await?;
    let Some(last) = history.last() else {
        return Err(Error::Handler);
    };
    let context = handler.source_context().await?;
    let shipment = Shipment::fold(&history).map_err(stopped)?;
    one_tenant(handler, &context, stream, &history).await?;
    shipment.belongs_to(signal.order).map_err(stopped)?;
    let Some(decision) = shipment.cancel(signal).map_err(stopped)? else {
        return Ok(());
    };
    let event = Decided {
        kind: decision.kind,
        payload: decision.payload,
    };
    handler
        .append(&context, stream, last.version, &[event])
        .await
}

/// Whether a shipment of the order was ever created. It reads in the pass's own
/// transaction, so it sees one that an earlier fact of the page appended.
async fn has_shipment(handler: &mut Handler<'_>, order: Option<&Value>) -> Result<bool, Error> {
    let values = vec![bind(order).map_err(stopped)?];
    let sql = SHIPMENT_SQL;
    let rows = run(handler, &Statement { sql, values }).await?;
    let Some(row) = rows.first() else {
        return Ok(false);
    };
    let id: Option<String> = row.try_get(0).map_err(|_| Error::State)?;
    // The incumbent asks whether the id is truthy.
    Ok(id.is_some_and(|id| !id.is_empty()))
}

/// The id of every shipment ever created for the order, in the pass's own
/// transaction. A creation that names none is `null`, as the incumbent writes it
/// into the stream's name, and no shipment has that stream.
async fn shipments(handler: &mut Handler<'_>, order: Option<&Value>) -> Result<Vec<String>, Error> {
    let values = vec![bind(order).map_err(stopped)?];
    let sql = SHIPMENTS_SQL;
    let rows = run(handler, &Statement { sql, values }).await?;
    let id = |row: &Row| {
        let id: Option<String> = row.try_get(0).map_err(|_| Error::State)?;
        Ok(id.unwrap_or_else(|| "null".into()))
    };
    rows.iter().map(id).collect()
}

const FOREIGN: &str = "SELECT EXISTS (SELECT FROM event_store_events WHERE stream_id = $1 AND stream_version <= $2::bigint AND (tenant_id = '' OR tenant_id <> $3))";

/// `assertCompleteHistoryTenant`: every event that was read has the fact's
/// tenant, or the command throws.
pub async fn one_tenant(
    handler: &Handler<'_>,
    context: &Context,
    stream: &str,
    history: &[Fact],
) -> Result<(), Error> {
    let read = history.last().map_or(0, |event| event.version);
    let statement = handler.prepare(FOREIGN).await?;
    let tenant = &context.audit.tenant_id;
    let rows = handler.query(&statement, &[&stream, &read, tenant]).await?;
    let [row] = rows.as_slice() else {
        return Err(Error::State);
    };
    if row.try_get(0).map_err(|_| Error::State)? {
        return Err(Error::Handler);
    }
    Ok(())
}

/// Runs a planned statement in the pass's transaction.
pub async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("ord_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"ord_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ, Type::INT4] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::INT8, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Busy), Error::Database));
        for stall in [Stop::Data, Stop::Coercion, Stop::Time] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(OrderSources::SIGNALS && !OrderSources::REACTION) }
        assert!(OrderSources::STREAM_PREFIXES.is_empty());
    }
}
