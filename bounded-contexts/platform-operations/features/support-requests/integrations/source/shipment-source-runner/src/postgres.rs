use crate::{Planned, REPLAY, Statement, Stop, case::Case, plan};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};
use chase_sets_support_request_page_runner::value::is;
use tokio_postgres::{
    Row,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ShipmentSources, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ShipmentSources, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ShipmentSources, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ShipmentSources, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::TIMESTAMPTZ)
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

/// A throw in the incumbent quarantines the stream on both sides. A fact or a
/// case it reads and this port does not stalls the group instead.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion | Stop::Order | Stop::Collation | Stop::Time => Error::State,
    }
}

/// Public so the host's registry reads that this group signals.
pub struct ShipmentSources;
impl Projection for ShipmentSources {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, and an effect its case already holds appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handlers also append, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let effect = match plan(row).map_err(stopped)? {
            None => return Ok(()),
            Some(Planned::Write(statement)) => {
                return run(handler, &statement).await.map(|_| ());
            }
            Some(Planned::Effect(effect)) => effect,
        };
        // The trigger the page does not tell, which the case itself then decides.
        let mut untold = None;
        if let Some((lookup, trigger)) = effect.lookup().map_err(stopped)? {
            let rows = run(handler, &lookup).await?;
            let found: Option<&str> = match rows.first() {
                None => None,
                Some(row) => row.try_get(0).map_err(|_| Error::State)?,
            };
            match found {
                None => untold = Some(trigger),
                Some(found) if found != trigger => return Ok(()),
                Some(_) => {}
            }
        }
        let stream = effect.stream().map_err(stopped)?;
        let history = handler.target_stream(&stream).await?;
        let case = Case::fold(&history).map_err(stopped)?;
        if let Some(trigger) = untold
            && !is(
                case.refund_trigger(effect.remedy).map_err(stopped)?,
                trigger,
            )
        {
            return Ok(());
        }
        let decided: Vec<_> = case
            .record(&effect)
            .map_err(stopped)?
            .into_iter()
            .map(|event| Decided {
                kind: event.kind,
                payload: event.payload,
            })
            .collect();
        if decided.is_empty() {
            return Ok(());
        }
        let loaded = history.last().map_or(0, |event| event.version);
        let context = handler.source_context().await?;
        handler.append(&context, &stream, loaded, &decided).await
    }
}

/// Runs a planned statement in the pass's transaction.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<Vec<Row>, Error> {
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
        let bind = TextBind(Some("shp_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"shp_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
        for ty in [Type::JSONB, Type::INT4, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::Coercion,
            Stop::Order,
            Stop::Collation,
            Stop::Time,
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(ShipmentSources::SIGNALS && !ShipmentSources::REACTION) }
        assert!(ShipmentSources::STREAM_PREFIXES.is_empty());
    }
}
