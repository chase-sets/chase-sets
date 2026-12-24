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
pub use forecast_grading::{ForecastGrading, run_forecast_grading};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub(crate) mod forecast_grading;
pub(crate) mod grade;

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Ledger, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Ledger, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Ledger, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Ledger, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The placeholder types the statement's casts give: the text, integer,
/// bigint, numeric, timestamptz and jsonb arrays and the bigint position.
const ACCEPTED: [Type; 7] = [
    Type::TEXT_ARRAY,
    Type::INT8,
    Type::INT4_ARRAY,
    Type::INT8_ARRAY,
    Type::NUMERIC_ARRAY,
    Type::TIMESTAMPTZ_ARRAY,
    Type::JSONB_ARRAY,
];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses the array literal for the placeholder's type exactly
/// as it parses the incumbent's (a malformed element fails on both sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        ACCEPTED.contains(ty)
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or a value this port does not
/// render, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::StringOf(_) | Stop::ArrayBind(_) => Error::State,
    }
}

struct Ledger;
impl Projection for Ledger {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. An entry is written once and a replayed
    // evaluation does nothing over it.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match plan(row).map_err(stopped)? {
            Some(statement) => run(handler, &statement).await.map(drop),
            None => Ok(()),
        }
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
        let bind = TextBind(Some("{\"a\",NULL}"));
        assert!(matches!(
            bind.encode_format(&Type::TEXT_ARRAY),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TEXT_ARRAY, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"{\"a\",NULL}");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT_ARRAY, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in ACCEPTED {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::TEXT,
            Type::INT4,
            Type::JSONB,
            Type::JSON_ARRAY,
            Type::TIMESTAMPTZ,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("listings")), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::StringOf("goalId"),
            Stop::ArrayBind("goalId"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
