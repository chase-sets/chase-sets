use crate::{
    EVENT_TYPES, OWNED_TABLES, Page, READ_SQL, REPLAY, STREAM_PREFIXES, Statement, Stop, TRUNCATE,
    funding_id, plan,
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
use serde_json::Value;
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Fundings, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Fundings, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Fundings, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Fundings, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The statements' placeholder types as PostgreSQL infers them from the
/// table: the text ids, account, reference and status, the jsonb state and
/// the bigint stream version.
const ACCEPTED: [Type; 3] = [Type::TEXT, Type::JSONB, Type::INT8];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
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

/// A throw in the incumbent handler quarantines the stream on both sides. A
/// row the incumbent's page read refuses itself, or a shape or bind this port
/// does not build, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Shape(_) | Stop::ArrayBind(_) | Stop::ObjectBind(_) => Error::State,
    }
}

struct Fundings;
impl Projection for Fundings {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !EVENT_TYPES.contains(&row.kind.as_str()) {
            return Ok(());
        }
        if !row.payload.is_object() {
            return Err(stopped(Stop::Data));
        }
        let funding = funding_id(&row.stream).map_err(stopped)?;
        let page = read(handler, &funding).await?;
        match plan(row, page).map_err(stopped)? {
            Some(statement) => run(handler, &statement).await,
            None => Ok(()),
        }
    }
}

/// The handler's read of the stored page, in the pass's transaction.
async fn read(handler: &mut Handler<'_>, funding: &str) -> Result<Option<Page>, Error> {
    let stmt = handler.prepare(READ_SQL).await?;
    if stmt.params() != [Type::TEXT] {
        return Err(Error::State);
    }
    let rows = handler.query(&stmt, &[&TextBind(Some(funding))]).await?;
    match rows.as_slice() {
        [] => Ok(None),
        [row] => Ok(Some(Page {
            state: row.try_get::<_, Value>(0).map_err(|_| Error::State)?,
            version: row.try_get::<_, i64>(1).map_err(|_| Error::State)?,
        })),
        _ => Err(Error::State),
    }
}

/// Runs the planned upsert.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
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
    handler.query(&stmt, &refs).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("wfp_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"wfp_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in ACCEPTED {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [
            Type::BOOL,
            Type::INT4,
            Type::JSON,
            Type::TEXT_ARRAY,
            Type::TIMESTAMPTZ,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_handler_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::Shape("refunds"),
            Stop::ArrayBind("accountId"),
            Stop::ObjectBind("accountId"),
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
