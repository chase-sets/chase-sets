use crate::observations::{self, Chunk, HALVES, Half, Scoped};
use crate::sql::{DELETE_SUMMARY_SQL, SCOPE_KEY_SQL, SUMMARY_SQL};
use crate::{
    Action, OWNED_TABLES, PROJECTION, REPLAY, STREAM_PREFIXES, Statement, Stop, TRUNCATE,
    admin_topic, invalidates, invalidation, plan, settle,
};
use bytes::BytesMut;
use chase_sets_catalog_reference_data_runner::catalog_topic;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        realtime::{self, Patch},
    },
    recovery::Reset,
};
use serde_json::Value;
use std::{cell::RefCell, collections::BTreeMap, slice::from_ref};
use tokio_postgres::{
    Row,
    types::{Format, IsNull, ToSql, Type, to_sql_checked},
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Observations::default(), endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Observations::default(), endpoints, owner).await
}

/// One leased step of the group's truncating reset and replay (see the shared
/// runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Observations::default(), endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Observations::default(), endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One value sent in text format, as node-postgres sends every bind, so
/// PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(
            *ty,
            Type::TEXT | Type::JSONB | Type::TIMESTAMPTZ | Type::INT4 | Type::INT8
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
/// incumbent's page read refuses itself, or a shape this port does not
/// follow, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Unported(_) => Error::State,
    }
}

/// With so many scopes waiting for their summaries no fact leaves more. Each is read whole, so this bounds what
/// the page still has to do once its time is up.
const WAITING: usize = 8;

/// The scopes whose summaries the open transaction still has to write, each with the time
/// of the last fact that changed it. A fact leaves them to the page's next one, so a scope
/// that many facts of a page change is read once and not for each.
#[derive(Default)]
struct Observations(RefCell<BTreeMap<Vec<String>, String>>);
impl Projection for Observations {
    const REPLAY: Replay = REPLAY;
    const STREAM_PREFIXES: &'static [&'static str] = STREAM_PREFIXES;
    // context.json: the group resets by truncating its owned tables.
    const RESET: Option<Reset> = Some(Reset::TruncateOwnedTables);
    const LEAVES_ACROSS_STREAMS: bool = true;
    fn leaves(&self, _: &Fact, _: &Fact) -> bool {
        self.0.borrow().len() < WAITING
    }
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        // What an earlier transaction left and rolled back is done by its facts again.
        if handler.left().is_empty() {
            self.0.take();
        }
        match plan(row).map_err(stopped)? {
            None => {}
            Some(Action::Statements(statements)) => {
                for Statement { sql, values } in &statements {
                    run(handler, sql, values).await?;
                }
            }
            Some(Action::Scoped(change)) => self.scoped(handler, &change, &row.recorded_at).await?,
            Some(Action::Chunk(appended)) => {
                self.chunk(handler, &appended, &row.recorded_at).await?;
            }
        }
        if !handler.may_leave() {
            self.summarize(handler).await?;
        }
        if !invalidates(row) {
            return Ok(());
        }
        // The wrapper records its patch after the handler, in the same
        // transaction, whatever the handler wrote.
        let (key, patch) = invalidation(row);
        realtime::record_with(
            handler,
            &Patch {
                source_global_position: row.position,
                projection_name: PROJECTION,
                patch_key: &key,
                topics: &[admin_topic()],
                recorded_at: &row.recorded_at,
                patch: &patch,
            },
            catalog_topic,
        )
        .await
    }
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        postgres::truncate_owned_tables(handler, TRUNCATE, OWNED_TABLES).await
    }
}

/// Runs a statement with text binds, refusing a placeholder of another type.
async fn run(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[Option<String>],
) -> Result<Vec<Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params().len() != values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = values.iter().map(|v| TextBind(v.as_deref())).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|bind| bind as _).collect();
    handler.query(&stmt, &refs).await
}

/// A text column, refusing one of another type.
fn column(row: &Row, at: usize) -> Result<String, Error> {
    row.try_get(at).map_err(|_| Error::Database)
}

/// A jsonb column read as text.
fn json(row: &Row, at: usize) -> Result<Value, Error> {
    serde_json::from_str(&column(row, at)?).map_err(|_| Error::State)
}

impl Observations {
    /// `projectObservationScopeChange`: the write. The summaries of the scope the
    /// observation was in and of the one it is in now wait for `summarize`.
    async fn scoped(
        &self,
        handler: &Handler<'_>,
        change: &Scoped,
        updated_at: &str,
    ) -> Result<(), Error> {
        let previous = scope(handler, &change.observation).await?;
        run(handler, change.write.sql, &change.write.values).await?;
        let next = scope(handler, &change.observation).await?;
        let mut waiting = self.0.borrow_mut();
        for key in [previous, next].into_iter().flatten() {
            waiting.insert(key, updated_at.to_owned());
        }
        Ok(())
    }

    /// The summary of each scope that waits, as of now. Only the last one counts, since nobody
    /// saw the page half done. One that PostgreSQL refuses may be an earlier fact's, so then
    /// each runs alone and answers for itself.
    async fn summarize(&self, handler: &Handler<'_>) -> Result<(), Error> {
        for (key, updated_at) in self.0.take() {
            let mut binds: Vec<Option<String>> = key.into_iter().map(Some).collect();
            let written = async {
                run(handler, DELETE_SUMMARY_SQL, &binds).await?;
                binds.push(Some(updated_at));
                run(handler, SUMMARY_SQL, &binds).await
            };
            written.await.map_err(|error| match error {
                Error::Handler if !handler.left().is_empty() => Error::State,
                error => error,
            })?;
        }
        Ok(())
    }

    /// Appends a chunk and, once it was the last of its half and the other half is
    /// there too, writes the observation and drops its assemblies.
    async fn chunk(
        &self,
        handler: &Handler<'_>,
        chunk: &Chunk,
        recorded_at: &str,
    ) -> Result<(), Error> {
        let rows = run(handler, chunk.append.sql, &chunk.append.values).await?;
        // The incumbent throws on a chunk without its header or out of order.
        let assembly = rows.first().ok_or(Error::Handler)?;
        let Some(expected) = chunk.completes else {
            return Ok(());
        };
        let record = observations::header(json(assembly, 1)?).map_err(stopped)?;
        let appended = observations::decode(&json(assembly, 2)?, expected);
        let other = chunk.half.other();
        let counterpart = match observations::inline(&record, other) {
            Some(value) => Ok(Some(value.clone())),
            None => {
                let rows = run(handler, other.read_sql(), from_ref(&chunk.observation)).await?;
                let chunks = rows.first().map(|row| json(row, 0)).transpose()?;
                observations::completed(&record, other, chunks.as_ref())
            }
        };
        let mut halves = settle([appended.map(Some), counterpart]).map_err(stopped)?;
        if chunk.half == Half::Evidence {
            halves.reverse();
        }
        let evidence = halves.pop().flatten();
        let source = halves.pop().flatten();
        let kind = column(assembly, 0)?;
        let change = observations::assembled(&kind, &record, source, evidence, recorded_at);
        let Some(change) = change.map_err(stopped)? else {
            return Ok(());
        };
        self.scoped(handler, &change, recorded_at).await?;
        for half in HALVES.iter().filter(|half| half.chunked(&record)) {
            run(handler, half.delete_sql(), from_ref(&chunk.observation)).await?;
        }
        Ok(())
    }
}

/// `readSourceObservationIntegrationScopeKey`.
async fn scope(
    handler: &Handler<'_>,
    observation: &Option<String>,
) -> Result<Option<Vec<String>>, Error> {
    let rows = run(handler, SCOPE_KEY_SQL, from_ref(observation)).await?;
    rows.first()
        .map(|row| (0..5).map(|at| column(row, at)).collect())
        .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("so_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"so_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in [Type::JSONB, Type::TIMESTAMPTZ, Type::INT4, Type::INT8] {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::BOOL, Type::JSON, Type::TEXT_ARRAY, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Unported("reason")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
