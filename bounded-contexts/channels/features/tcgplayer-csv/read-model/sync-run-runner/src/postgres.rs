use crate::{
    HELD_SQL, OWNED_TABLES, Plan, REPLAY, STREAM_PREFIXES, Statement, Stop, TRUNCATE, VERSION_SQL,
    plan,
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
    postgres::run_once(ChannelSyncRuns, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ChannelSyncRuns, endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ChannelSyncRuns, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ChannelSyncRuns, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        [
            Type::TEXT,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::INT8,
            Type::INT4,
        ]
        .contains(ty)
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

/// A fact the incumbent's codec refuses quarantines the stream on both sides.
/// One its page read refuses, or one whose time this port does not read, stalls
/// the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Time => Error::State,
    }
}

struct ChannelSyncRuns;
impl Projection for ChannelSyncRuns {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

/// Projects one fact, for a command that stored it in this transaction as well as
/// for the group.
pub async fn apply(handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
    match plan(row).map_err(stopped)? {
        None => Ok(()),
        Some(Plan::Create {
            insert,
            members,
            run,
            reservation,
            count,
            digest,
        }) => {
            if write(handler, &insert).await? == 1 {
                return write(handler, &members).await.map(drop);
            }
            // The API writes a run with its fact, so this is the usual case.
            let held = stored(handler, HELD_SQL, &run).await?;
            let matches = match &held {
                Some(held) => {
                    read::<String>(held, 0)? == reservation
                        && read::<i32>(held, 1)? == count
                        && read::<String>(held, 2)? == digest
                        && read::<i64>(held, 3)? >= row.version
                }
                None => false,
            };
            settled(matches)
        }
        Some(Plan::Change { update, run }) => {
            if write(handler, &update).await? == 1 {
                return Ok(());
            }
            let held = stored(handler, VERSION_SQL, &run).await?;
            let reached = match &held {
                Some(held) => read::<i64>(held, 0)? >= row.version,
                None => false,
            };
            settled(reached)
        }
    }
}

/// The incumbent throws, which quarantines the stream, when a write that
/// changed nothing was not already applied.
fn settled(applied: bool) -> Result<(), Error> {
    applied.then_some(()).ok_or(Error::Handler)
}

/// Runs a planned statement in the pass's transaction and counts its rows.
async fn write(handler: &mut Handler<'_>, planned: &Statement) -> Result<u64, Error> {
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

/// The stored run, read by its key.
async fn stored(
    handler: &mut Handler<'_>,
    sql: &'static str,
    run: &str,
) -> Result<Option<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != [Type::TEXT] {
        return Err(Error::State);
    }
    Ok(handler.query(&stmt, &[&run]).await?.into_iter().next())
}

/// A column of its schema's type. Another type is this port's error, not the fact's.
fn read<'a, T: tokio_postgres::types::FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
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
        for ty in [
            Type::TEXT,
            Type::JSONB,
            Type::TIMESTAMPTZ,
            Type::INT8,
            Type::INT4,
        ] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::BOOL, Type::INT2, Type::JSON, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_refused_decode_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Data), Error::State));
        assert!(matches!(stopped(Stop::Time), Error::State));
        assert!(matches!(settled(true), Ok(())));
        assert!(matches!(settled(false), Err(Error::Handler)));
    }
}
