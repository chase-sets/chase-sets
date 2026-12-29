use crate::{REPLAY, STREAM_PREFIXES, Statement, Stop, plan};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked, job::JobPass,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
pub use curve::{Dials, Policy as DemandCurvePolicy};
pub use demand_curve_closer::{DemandCurves, market_dials, run_demand_curves};
pub use estimates_closer::{MarketEstimates, run_market_estimates};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub(crate) mod curve;
pub(crate) mod demand_curve_closer;
pub(crate) mod estimate;
pub(crate) mod estimates_closer;

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Estimates, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Estimates, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Estimates, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Estimates, endpoints, owner, stream).await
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
            Type::TEXT | Type::INT8 | Type::TIMESTAMPTZ | Type::NUMERIC | Type::INT4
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

struct Estimates;
impl Projection for Estimates {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. The upsert is guarded by the stream's
    // version, so a replay converges over the kept rows without a reset.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let statement = match plan(row) {
            Ok(Some(statement)) => statement,
            Ok(None) => return Ok(()),
            // A throw in the incumbent quarantines the stream on both sides.
            Err(Stop::Poison(_)) => return Err(Error::Handler),
            // A row the incumbent stalls on itself (a non-object payload),
            // or a bind this port does not build: stall the group rather
            // than quarantine its stream.
            Err(Stop::Data | Stop::Bind(_)) => {
                return Err(Error::State);
            }
        };
        run(handler, &statement).await.map(drop)
    }
}

async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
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
    handler.execute(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("true"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"true");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::INT8, Type::TIMESTAMPTZ, Type::NUMERIC, Type::INT4] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::BOOL, Type::JSONB, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
