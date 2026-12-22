use crate::{REPLAY, REQUESTED, Stop, request};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Handler, Projection,
        append::{Context, Decided, now},
    },
    recovery::Reset,
};

const HEAD: &str =
    "SELECT current_version::int8 FROM event_store_streams WHERE stream_id = $1";

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ManagedOfferRequest, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ManagedOfferRequest, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ManagedOfferRequest, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ManagedOfferRequest, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on it itself.
        Stop::Data => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct ManagedOfferRequest;
impl Projection for ManagedOfferRequest {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay names the same work for each fact, and
    // work that was requested before is not requested again.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(request) = request(row).map_err(stopped)? else {
            return Ok(());
        };
        let stream = request.stream();
        // The incumbent appends expecting no stream and takes the conflict to
        // mean the work was requested before, however far it has gone since.
        let head = handler.prepare(HEAD).await?;
        let head = match handler.query(&head, &[&stream]).await?.first() {
            Some(row) => row.try_get(0).map_err(|_| Error::State)?,
            None => 0_i64,
        };
        if head != 0 {
            return Ok(());
        }
        // The incumbent passes on the fact's tenant and audit, not its trace.
        let context = Context {
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
            ..handler.source_context().await?
        };
        let event = Decided {
            kind: REQUESTED,
            payload: request.payload(&now()?),
        };
        handler.append(&context, &stream, 0, &[event]).await
    }
}
