use crate::{INSERT, REPLAY, Stop, plan};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::types::{ToSql, Type};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ItemFacts, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ItemFacts, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ItemFacts, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ItemFacts, endpoints, owner, stream).await
}

struct ItemFacts;
impl Projection for ItemFacts {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, as the incumbent's own replay does.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let statement = match plan(row) {
            Ok(Some(statement)) => statement,
            Ok(None) => return Ok(()),
            // A throw in the incumbent quarantines the stream on both sides.
            Err(Stop::Poison) => return Err(Error::Handler),
            // A non-object payload the incumbent's page read refuses itself.
            Err(Stop::Data) => return Err(Error::State),
        };
        let stmt = handler.prepare(INSERT).await?;
        if stmt.params() != [Type::TEXT, Type::TEXT, Type::TEXT] {
            return Err(Error::State);
        }
        // Each id is a string sent as itself; PostgreSQL's text input is the
        // same in either format (a NUL byte fails on both sides).
        let [item, account, product] = &statement.values;
        let binds: [&(dyn ToSql + Sync); 3] = [item, account, product];
        handler.execute(&stmt, &binds).await.map(drop)
    }
}
