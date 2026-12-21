use crate::{
    DELETE_SQL, LOCK_SQL, OWNED_TABLES, REPLAY, RESOLVED, STREAM_PAGE, STREAM_PREFIXES, STREAM_SQL,
    Statement, Stop, Stored, TRUNCATE, UPSERT_SQL, data, delete, lines, page, target, upsert,
    writes,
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
    postgres::run_once(Contents, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Contents, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Contents, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Contents, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The lock's placeholder type as PostgreSQL infers it.
const LOCK_PARAMS: [Type; 1] = [Type::TEXT];
/// The stream read's.
const STREAM_PARAMS: [Type; 3] = [Type::TEXT, Type::INT8, Type::INT8];
/// The delete's.
const DELETE_PARAMS: [Type; 2] = [Type::TEXT, Type::TEXT];
/// The upsert's, as PostgreSQL infers them from the table.
const UPSERT_PARAMS: [Type; 19] = [
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::TEXT,
    Type::JSONB,
    Type::TEXT,
    Type::INT4,
    Type::TEXT,
    Type::JSONB,
    Type::NUMERIC,
    Type::TEXT,
    Type::JSONB,
    Type::JSONB,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT4,
    Type::TIMESTAMPTZ,
];

/// None for a statement this port does not run, which stalls the group.
fn params(sql: &'static str) -> Option<&'static [Type]> {
    match sql {
        LOCK_SQL => Some(&LOCK_PARAMS),
        DELETE_SQL => Some(&DELETE_PARAMS),
        UPSERT_SQL => Some(&UPSERT_PARAMS),
        _ => None,
    }
}

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's (a quantity or time it cannot parse fails on both
/// sides).
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::JSONB | Type::INT4 | Type::NUMERIC | Type::TIMESTAMPTZ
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

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or one this port does not build,
/// stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::ArrayBind(_) | Stop::ObjectBind(_) | Stop::Selection | Stop::History => {
            Error::State
        }
    }
}

/// Runs a planned statement, refusing an unknown statement or a placeholder
/// of another type.
async fn run(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let expected = params(planned.sql).ok_or(Error::State)?;
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params() != expected || planned.values.len() != expected.len() {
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

/// `readCompleteStream` over the projection's transaction: pages of 500 from
/// version 1 until a short page. A row it would refuse stalls the group.
async fn history(handler: &mut Handler<'_>, stream: &str) -> Result<Vec<Stored>, Error> {
    let stmt = handler.prepare(STREAM_SQL).await?;
    if stmt.params() != STREAM_PARAMS {
        return Err(Error::State);
    }
    let mut stored = Vec::new();
    let mut from: i64 = 1;
    loop {
        let rows = handler
            .query(&stmt, &[&stream, &from, &STREAM_PAGE])
            .await?;
        let full = rows.len() as i64 == STREAM_PAGE;
        let decoded = rows
            .iter()
            .map(|row| {
                Ok((
                    row.try_get::<_, i64>(0)?,
                    row.try_get::<_, String>(1)?,
                    row.try_get::<_, Value>(2)?,
                    row.try_get::<_, Value>(3)?,
                ))
            })
            .collect::<Result<Vec<_>, tokio_postgres::Error>>()
            .map_err(|_| Error::State)?;
        let mut next = page(decoded, from).map_err(stopped)?;
        let last = next.last().map(|s| s.version);
        stored.append(&mut next);
        match last {
            Some(version) if full && version < i64::MAX => from = version + 1,
            Some(_) if full => return Err(Error::State),
            _ => return Ok(stored),
        }
    }
}

struct Contents;
impl Projection for Contents {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned table.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if row.kind != RESOLVED {
            return Ok(());
        }
        let data = data(row).map_err(stopped)?;
        let target = target(data).map_err(stopped)?;
        run(
            handler,
            &Statement {
                sql: LOCK_SQL,
                values: vec![Some(target.lock.clone())],
            },
        )
        .await?;
        let stored = history(handler, &target.stream).await?;
        if !writes(&target, &stored, row.version).map_err(stopped)? {
            return Ok(());
        }
        run(handler, &delete(data).map_err(stopped)?).await?;
        for line in lines(data).map_err(stopped)? {
            run(handler, &upsert(data, line).map_err(stopped)?).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("[{\"a\":1}]"));
        assert!(matches!(bind.encode_format(&Type::JSONB), Format::Text));
        assert!(matches!(
            bind.to_sql(&Type::JSONB, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"[{\"a\":1}]");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::INT4, Type::NUMERIC, Type::TIMESTAMPTZ] {
            assert!(TextBind::accepts(&ty), "{ty}");
        }
        for ty in [Type::BOOL, Type::INT8, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty), "{ty}");
        }
    }

    #[test]
    fn each_statement_names_its_placeholders() {
        let len = |sql| params(sql).map(<[Type]>::len);
        assert_eq!(len(LOCK_SQL), Some(1));
        assert_eq!(len(DELETE_SQL), Some(2));
        assert_eq!(len(UPSERT_SQL), Some(19));
        assert_eq!(len(STREAM_SQL), None);
        assert_eq!(len("SELECT 1"), None);
    }

    #[test]
    fn only_a_poisoning_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison("x")), Error::Handler));
        for stall in [
            Stop::Data,
            Stop::ArrayBind("key"),
            Stop::ObjectBind("key"),
            Stop::Selection,
            Stop::History,
        ] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
