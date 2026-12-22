use crate::{
    DEFAULT_TEMPLATE, MESSAGE_LOCK_SQL, MESSAGE_SENT_SQL, MESSAGE_SETTING_SQL, REPLAY, Statement,
    Stop, Told, WriteBack, plan, shipped_message,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::{
    Row,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(TrackingWriteBacks, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(TrackingWriteBacks, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(TrackingWriteBacks, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(TrackingWriteBacks, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ].contains(ty)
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

/// A fact the incumbent's handler throws on quarantines the stream on both
/// sides. One its page read refuses, or one this port does not coerce, stalls
/// the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion(_) => Error::State,
    }
}

struct TrackingWriteBacks;
impl Projection for TrackingWriteBacks {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay adds the work a row is missing for
    // and leaves every claim and outcome alone, as the incumbent's own does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let told = plan(row).map_err(stopped)?;
        if told.is_empty() {
            return Ok(());
        }
        let tenant = handler.source_audit().await?.tenant_id;
        for order in &told {
            let statement = match order {
                Told::Ebay(shipment) => shipment.statement(&tenant),
                // An earlier order of this fact may already message this buyer.
                Told::Tcgplayer(write_back) => {
                    let message = message(handler, write_back).await?;
                    write_back
                        .statement(&tenant, message.as_deref())
                        .map_err(stopped)?
                }
            };
            write(handler, &statement).await?;
        }
        Ok(())
    }
}

/// `renderTrackingWriteBackShippedMessage`: the buyer's one message for a
/// tracked order, or `None`.
async fn message(
    handler: &mut Handler<'_>,
    write_back: &WriteBack,
) -> Result<Option<String>, Error> {
    let Some(tracking) = &write_back.tracking else {
        return Ok(None);
    };
    let connection = write_back.connection.as_str();
    let order = [connection, write_back.order.as_str()];
    read(handler, MESSAGE_LOCK_SQL, &order).await?;
    if !read(handler, MESSAGE_SENT_SQL, &order).await?.is_empty() {
        return Ok(None);
    }
    let saved = read(handler, MESSAGE_SETTING_SQL, &[connection]).await?;
    let (enabled, template) = match saved.first() {
        None => (true, DEFAULT_TEMPLATE),
        Some(row) => (
            row.try_get(0).map_err(|_| Error::State)?,
            row.try_get(1).map_err(|_| Error::State)?,
        ),
    };
    Ok(shipped_message(enabled, template, tracking.url.as_deref()))
}

/// Runs a planned statement in the pass's transaction.
async fn write(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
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
    handler.execute(&stmt, &refs).await.map(drop)
}

/// A query over text parameters.
async fn read(
    handler: &mut Handler<'_>,
    sql: &'static str,
    values: &[&str],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params().len() != values.len() || stmt.params().iter().any(|ty| *ty != Type::TEXT) {
        return Err(Error::State);
    }
    let refs: Vec<&(dyn ToSql + Sync)> = values.iter().map(|v| v as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("id_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"id_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::TEXT, Type::JSONB, Type::TIMESTAMPTZ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::BOOL, Type::INT8, Type::JSON, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Data), Error::State));
        assert!(matches!(
            stopped(Stop::Coercion("connectionId")),
            Error::State
        ));
    }
}
