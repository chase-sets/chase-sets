use crate::{REPLAY, envelope::plan};
use chase_sets_discovery_search_projection::apply::{
    self, BUDGET, Cursor, Reply, Transaction, rebuild::rebuild,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, Receipt, Recovered,
    Recovery, Request as RecoveryRequest, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use std::collections::HashMap;
use tokio::sync::{mpsc, oneshot};

mod statements;

pub struct Endpoints<'a> {
    pub catalog: Endpoint<'a>,
    pub discovery: Endpoint<'a>,
    pub control: Endpoint<'a>,
}

impl<'a> From<Endpoints<'a>> for postgres::Endpoints<'a> {
    fn from(endpoints: Endpoints<'a>) -> Self {
        Self {
            source: endpoints.catalog,
            target: endpoints.discovery,
            control: endpoints.control,
        }
    }
}

pub async fn run_once(
    endpoints: Endpoints<'_>,
    owner: &str,
    aliases: bool,
) -> Result<Receipt, Error> {
    postgres::run_once(Search { aliases }, endpoints.into(), owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    aliases: bool,
) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Search { aliases }, endpoints.into(), owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`). A
/// reset rebuilds and swaps the search index from the mirrors in its own
/// transaction, as the incumbent's `rebuildDiscoverySearchIndex` does.
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    aliases: bool,
    request: RecoveryRequest,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Search { aliases }, endpoints.into(), owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`). A cascading
/// event refreshes at most one budget per retry.
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    aliases: bool,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Search { aliases }, endpoints.into(), owner, stream).await
}

// The backend is synchronous and needs each result to choose its next statement.
// Only the planner runs off-thread. Dropping this pass closes the channel; no
// background task owns a session, a transaction, or permission to keep writing.
type Answer<T> = oneshot::Sender<Result<T, Error>>;
enum Request {
    Query(&'static str, Vec<Value>, Answer<Reply>),
    Load(Answer<Cursor>),
    Save(Cursor, u32, Answer<()>),
}

/// The handler channel and the handler's fan-out allowance, read before the
/// blocking apply starts.
struct Port(mpsc::Sender<Request>, usize);
impl Port {
    fn call<T>(&self, request: impl FnOnce(Answer<T>) -> Request) -> Result<T, Error> {
        let (tx, rx) = oneshot::channel();
        self.0
            .blocking_send(request(tx))
            .map_err(|_| Error::State)?;
        rx.blocking_recv().map_err(|_| Error::State)?
    }
}

impl Transaction for Port {
    type Error = Error;
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, Error> {
        self.call(|tx| Request::Query(sql, binds.to_owned(), tx))
    }
    fn load_cursor(&mut self) -> Result<Cursor, Error> {
        self.call(Request::Load)
    }
    fn save_cursor(&mut self, cursor: Cursor, refreshed: usize) -> Result<(), Error> {
        let count = u32::try_from(refreshed).map_err(|_| Error::State)?;
        self.call(|tx| Request::Save(cursor, count, tx))
    }
    fn allowance(&mut self) -> Result<usize, Error> {
        Ok(self.1)
    }
    fn now(&mut self) -> Result<String, Error> {
        let now = DateTime::<Utc>::from(std::time::SystemTime::now());
        Ok(now.to_rfc3339_opts(SecondsFormat::Millis, true))
    }
}

async fn load(handler: &mut Handler<'_>) -> Result<Cursor, Error> {
    // Cut C has one site per event and a fixed page size. Never let it
    // traverse a full page on a smaller remaining budget.
    if handler.remaining() != Some(BUDGET as u32) {
        return Err(Error::State);
    }
    let cursor = handler.next_cursor().await?;
    Ok(Cursor {
        cursor_id: cursor.id,
        completed: cursor.completed,
    })
}

/// Runs the synchronous backend on a blocking thread and answers its statements
/// on the handler's transaction, in order.
async fn drive<T: Send + 'static>(
    handler: &mut Handler<'_>,
    work: impl FnOnce(&mut Port) -> Result<T, apply::Error<Error>> + Send + 'static,
) -> Result<T, Error> {
    let allowance = handler.allowance().map_or(0, |n| n as usize);
    let (tx, mut requests) = mpsc::channel(1);
    let worker = tokio::task::spawn_blocking(move || {
        work(&mut Port(tx, allowance)).map_err(|e| match e {
            apply::Error::Port(error) => error,
            _ => Error::Handler,
        })
    });
    let mut prepared = HashMap::new();
    while let Some(request) = requests.recv().await {
        match request {
            Request::Query(sql, values, reply) => {
                let result = statements::query(handler, &mut prepared, sql, &values).await;
                reply.send(result).map_err(|_| Error::State)?;
            }
            Request::Load(reply) => {
                reply.send(load(handler).await).map_err(|_| Error::State)?;
            }
            Request::Save(cursor, count, reply) => {
                let site = postgres::Cursor {
                    id: cursor.cursor_id,
                    completed: cursor.completed,
                };
                let result = handler.save_cursor(site, count).await;
                reply.send(result).map_err(|_| Error::State)?;
            }
        }
    }
    worker.await.map_err(|_| Error::State)?
}

// The incumbent's reset also rebinds the public suggestion and similar-items
// reader views when they exist. That path is not proven natively, so a reset
// with either view installed is refused and the worker's TypeScript recovery
// runs instead. The view lifecycle lock keeps an installer out until this
// transaction ends; the rebuild takes it again (reentrant) before its own probe.
const VIEW_LIFECYCLE: &str = "SELECT pg_advisory_xact_lock(hashtextextended('discovery-suggestion-reader-view-lifecycle', 0))";
const NO_READER_VIEWS: &str = "SELECT to_regclass('public.discovery_suggestion_items') IS NULL AND to_regclass('public.discovery_similar_items_reader') IS NULL";

struct Search {
    aliases: bool,
}
impl Projection for Search {
    const REPLAY: Replay = REPLAY;
    // context.json: discovery-search-item-projection resets by generation cutover,
    // with rebuildDiscoverySearchIndex as its own reset.
    const RESET: Option<Reset> = Some(Reset::GenerationCutover);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let plan = plan(row).map_err(|_| Error::Handler)?;
        let aliases = self.aliases;
        // Handler::finish derives the page outcome from the saved cursor.
        drive(handler, move |port| {
            apply::apply(port, &plan, aliases).map(drop)
        })
        .await
    }
    async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        let lock = handler.prepare(VIEW_LIFECYCLE).await?;
        handler.query(&lock, &[]).await?;
        let probe = handler.prepare(NO_READER_VIEWS).await?;
        let rows = handler.query(&probe, &[]).await?;
        match rows.as_slice() {
            [row] if matches!(row.try_get::<_, bool>(0), Ok(true)) => {}
            [_] => return Err(Error::Handler),
            _ => return Err(Error::State),
        }
        let aliases = self.aliases;
        drive(handler, move |port| rebuild(port, aliases)).await
    }
}
