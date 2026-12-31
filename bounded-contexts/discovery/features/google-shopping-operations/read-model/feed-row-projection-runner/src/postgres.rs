use crate::{REPLAY, envelope::plan};
use chase_sets_discovery_google_shopping_feed_row_projection::DecodeError;
use chase_sets_discovery_google_shopping_feed_row_projection::apply::{
    self, BUDGET, Cursor, Reply, Transaction,
};
use chase_sets_discovery_google_shopping_feed_row_projection::row::RowError;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, Receipt, Recovered,
    Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use serde_json::Value;
use std::collections::HashMap;
use tokio::sync::{mpsc, oneshot};

mod statements;

pub struct Endpoints<'a> {
    pub catalog: Endpoint<'a>,
    pub discovery: Endpoint<'a>,
    pub control: Endpoint<'a>,
}

/// The native host serves this group through the shared runner's endpoints:
/// Catalog is its source and Discovery its target.
impl<'a> From<postgres::Endpoints<'a>> for Endpoints<'a> {
    fn from(endpoints: postgres::Endpoints<'a>) -> Self {
        Self {
            catalog: endpoints.source,
            discovery: endpoints.target,
            control: endpoints.control,
        }
    }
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

/// `indexing` is the worker's `CHASE_SETS_MARKETPLACE_INDEXING` decision (see
/// the backend's `indexing_enabled`).
pub async fn run_once(
    endpoints: Endpoints<'_>,
    owner: &str,
    indexing: bool,
) -> Result<Receipt, Error> {
    postgres::run_once(FeedRows { indexing }, endpoints.into(), owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    indexing: bool,
) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(FeedRows { indexing }, endpoints.into(), owner).await
}

/// One leased step of the group's reset and replay (see `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    indexing: bool,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(FeedRows { indexing }, endpoints.into(), owner, request).await
}

/// An operator's retry of one blocked stream (see `retry_fenced`). A cascading
/// event refreshes at most one budget per retry.
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    indexing: bool,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(FeedRows { indexing }, endpoints.into(), owner, stream).await
}

/// `refreshGoogleShoppingFeedRowForListing` on another projection's handler
/// transaction: the Discovery market projection refreshes one listing's row
/// through the same backend path. False when the listing is gone. It never
/// touches the calling handler's cascade cursors.
pub async fn refresh_listing(
    handler: &mut Handler<'_>,
    listing_id: &str,
    reason: &'static str,
    requested_at: &str,
    indexing: bool,
) -> Result<bool, Error> {
    let (listing_id, requested_at) = (listing_id.to_owned(), requested_at.to_owned());
    drive(handler, move |port| {
        apply::refresh_listing(port, &listing_id, reason, &requested_at, indexing)
    })
    .await
}

// The backend is synchronous and needs each result to choose its next statement.
// Only the planner runs off-thread. Dropping this pass closes the channel; no
// background task owns a session, a transaction, or permission to keep writing.
type Answer<T> = oneshot::Sender<Result<T, Error>>;
enum Call {
    Query(&'static str, Vec<Value>, Answer<Reply>),
    Load(Answer<Cursor>),
    Save(Cursor, u32, Answer<()>),
}

/// The handler channel and the handler's fan-out allowance, read before the
/// blocking apply starts.
struct Port(mpsc::Sender<Call>, usize);
impl Port {
    fn call<T>(&self, call: impl FnOnce(Answer<T>) -> Call) -> Result<T, Error> {
        let (tx, rx) = oneshot::channel();
        self.0.blocking_send(call(tx)).map_err(|_| Error::State)?;
        rx.blocking_recv().map_err(|_| Error::State)?
    }
}

impl Transaction for Port {
    type Error = Error;
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, Error> {
        self.call(|tx| Call::Query(sql, binds.to_owned(), tx))
    }
    fn load_cursor(&mut self) -> Result<Cursor, Error> {
        self.call(Call::Load)
    }
    fn save_cursor(&mut self, cursor: Cursor, refreshed: usize) -> Result<(), Error> {
        let count = u32::try_from(refreshed).map_err(|_| Error::State)?;
        self.call(|tx| Call::Save(cursor, count, tx))
    }
    fn allowance(&mut self) -> Result<usize, Error> {
        Ok(self.1)
    }
}

async fn load(handler: &mut Handler<'_>) -> Result<Cursor, Error> {
    // One fan-out site per event and a fixed page size. Never let it traverse
    // a full page on a smaller remaining budget.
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
async fn drive<R: Send + 'static>(
    handler: &mut Handler<'_>,
    work: impl FnOnce(&mut Port) -> Result<R, apply::Error<Error>> + Send + 'static,
) -> Result<R, Error> {
    let allowance = handler.allowance().map_or(0, |n| n as usize);
    let (tx, mut calls) = mpsc::channel(1);
    let worker = tokio::task::spawn_blocking(move || {
        work(&mut Port(tx, allowance)).map_err(|e| match e {
            apply::Error::Port(error) => error,
            // Where the incumbent may apply what the port refuses, stall the
            // group (as a top-level JSONB decode refusal does) rather than
            // quarantine a stream the incumbent would keep; handback is the exit.
            apply::Error::Row(RowError::AssetOrder | RowError::ImageHost) => Error::State,
            // A malformed fact row, or a row the incumbent's builder throws on.
            // A double-encoded JSONB string is mostly a `JSON.parse` failure,
            // which the incumbent quarantines too (see the README).
            apply::Error::InvalidRow | apply::Error::Row(_) => Error::Handler,
        })
    });
    let mut prepared = HashMap::new();
    while let Some(call) = calls.recv().await {
        match call {
            Call::Query(sql, values, reply) => {
                let result = statements::query(handler, &mut prepared, sql, &values).await;
                reply.send(result).map_err(|_| Error::State)?;
            }
            Call::Load(reply) => {
                reply.send(load(handler).await).map_err(|_| Error::State)?;
            }
            Call::Save(cursor, count, reply) => {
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

/// Whether the fact has anything to do: its card has a listing, or an earlier transaction
/// began this fact's cascade, whose cursor the ordinary path then ends.
const WORK: &str = r#"SELECT EXISTS (
       SELECT 1 FROM discovery_market_listings WHERE catalog_catalog_item_id = $1
     ) OR EXISTS (
       SELECT 1 FROM event_projection_cascade_progress
       WHERE projection_key = $2 AND event_id = $3
     )"#;

async fn has_work(handler: &Handler<'_>, card: &str, row: &Fact) -> Result<bool, Error> {
    let statement = handler.prepare(WORK).await?;
    let rows = handler
        .query(&statement, &[&card, &REPLAY.checkpoint, &row.id])
        .await?;
    match rows.as_slice() {
        [row] => row.try_get(0).map_err(|_| Error::Database),
        _ => Err(Error::Database),
    }
}

struct FeedRows {
    indexing: bool,
}
impl Projection for FeedRows {
    const REPLAY: Replay = REPLAY;
    // context.json: discovery-google-shopping-feed-row-projection resets by
    // replay alone; its rows are upserts keyed by listing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let plan = plan(row).map_err(|e| match e {
            // The incumbent's stream-id extraction throws too.
            DecodeError::WrongStream => Error::Handler,
            // A null or non-text item id the incumbent no-ops on or binds as
            // text, or an envelope the runner never builds: stall, not quarantine.
            DecodeError::InvalidPayload(_) | DecodeError::UnknownEvent => Error::State,
        })?;
        // Most cards have no listing yet when their facts arrive.
        if !has_work(handler, &plan.catalog_item_id, row).await? {
            return Ok(());
        }
        let indexing = self.indexing;
        // Handler::finish derives the page outcome from the saved cursor.
        drive(handler, move |port| {
            apply::apply(port, &plan, indexing).map(drop)
        })
        .await
    }
}
