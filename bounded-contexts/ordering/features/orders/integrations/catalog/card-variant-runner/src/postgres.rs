use crate::{REPLAY, Refusal, keep};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use tokio_postgres::types::Type;

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(CardVariants, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(CardVariants, endpoints, owner).await
}

/// One leased step of the group's replay-only recovery (see the shared runner's
/// `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(CardVariants, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(CardVariants, endpoints, owner, stream).await
}

struct CardVariants;
impl Projection for CardVariants {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay writes each item's row again in place.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let planned = match keep(row) {
            Ok(Some(planned)) => planned,
            Ok(None) => return Ok(()),
            // The incumbent throws here, which quarantines the stream.
            Err(Refusal::Stream) => return Err(Error::Handler),
            // The incumbent stalls on such a row itself.
            Err(Refusal::Data) => return Err(Error::State),
        };
        let stmt = handler.prepare(planned.sql).await?;
        if stmt.params() != [Type::TEXT, Type::TEXT] {
            return Err(Error::State);
        }
        handler
            .execute(&stmt, &[&planned.item, &planned.value])
            .await
            .map(drop)
    }
}
