use crate::{REPLAY, STREAM_PREFIXES, Statement, Stop, plan};
pub use activity_digest::{ActivityDigest, run_activity_digest};
pub use decision_recovery::{DecisionRecovery, FURTHER, run_decision_recovery};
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
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub(crate) mod activity_digest;
pub(crate) mod decision_recovery;

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Evaluations, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Evaluations, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Evaluations, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Evaluations, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The placeholder types the statements' columns and casts give.
const ACCEPTED: [Type; 6] = [
    Type::TEXT,
    Type::INT4,
    Type::INT8,
    Type::TIMESTAMPTZ,
    Type::JSONB,
    Type::TEXT_ARRAY,
];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's type exactly as it parses the
/// incumbent's (a malformed value fails on both sides).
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
        Stop::Data | Stop::Bind(_) => Error::State,
    }
}

struct Evaluations;
impl Projection for Evaluations {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: replay-only. The digest compacts old facts into the
    // outcome row, so a replay runs over the kept rows.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(evaluation) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        run(handler, &evaluation.row).await?;
        run(handler, &evaluation.facts).await?;
        // After the facts, as the incumbent: PostgreSQL refuses a malformed
        // listing there before its id is read.
        let outcomes = evaluation.outcomes().map_err(stopped)?;
        run(handler, &outcomes).await.map(drop)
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
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in ACCEPTED {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::JSON, Type::NUMERIC, Type::INT4_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("trigger")), Error::Handler));
        for stall in [Stop::Data, Stop::Bind("listingId")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
