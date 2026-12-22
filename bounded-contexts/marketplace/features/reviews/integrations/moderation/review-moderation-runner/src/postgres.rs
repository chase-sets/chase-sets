use crate::{REPLAY, Stop, command, decide};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
    time,
};
use std::time::{SystemTime, UNIX_EPOCH};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ReviewModeration, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ReviewModeration, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ReviewModeration, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ReviewModeration, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // read the second.
        Stop::Data | Stop::Time => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// `new Date().toISOString()`, which each command stamps its event with.
fn now() -> Result<String, Error> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .and_then(time::iso)
        .ok_or(Error::State)
}

/// Public so the host's registry reads that this group is a reaction.
pub struct ReviewModeration;
impl Projection for ReviewModeration {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and
    // what an operator already withdrew or redacted appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(command) = command(row).map_err(stopped)? else {
            return Ok(());
        };
        let now = now()?;
        let history = handler.target_stream(&command.stream).await?;
        let Some(decided) = decide(&history, &command, &now).map_err(stopped)? else {
            return Ok(());
        };
        let loaded = history.last().map_or(0, |event| event.version);
        let context = handler.source_context().await?;
        let event = Decided {
            kind: decided.kind,
            payload: decided.payload,
        };
        handler
            .append(&context, &command.stream, loaded, &[event])
            .await
    }
}
