use crate::{Group, HOLD_REPLAY, SCORING_REPLAY, Stop, command, decide};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Hold => postgres::run_once(ReviewHolds, endpoints, owner).await,
        Group::Scoring => postgres::run_once(ReviewScoring, endpoints, owner).await,
    }
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Option<Applied>, Error> {
    match group {
        Group::Hold => postgres::run_fenced(ReviewHolds, endpoints, owner).await,
        Group::Scoring => postgres::run_fenced(ReviewScoring, endpoints, owner).await,
    }
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    match group {
        Group::Hold => postgres::recover_fenced(ReviewHolds, endpoints, owner, request).await,
        Group::Scoring => postgres::recover_fenced(ReviewScoring, endpoints, owner, request).await,
    }
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    match group {
        Group::Hold => postgres::retry_fenced(ReviewHolds, endpoints, owner, stream).await,
        Group::Scoring => postgres::retry_fenced(ReviewScoring, endpoints, owner, stream).await,
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the others.
        Stop::Data | Stop::Shape | Stop::Collation => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct ReviewHolds;
impl Projection for ReviewHolds {
    const REPLAY: Replay = HOLD_REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and a
    // lifecycle time the stream has already reached appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, Group::Hold, row).await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct ReviewScoring;
impl Projection for ReviewScoring {
    const REPLAY: Replay = SCORING_REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and a
    // support stream version already scored appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, Group::Scoring, row).await
    }
}

async fn apply(handler: &mut Handler<'_>, group: Group, row: &Fact) -> Result<(), Error> {
    let Some(command) = command(row).map_err(stopped)? else {
        return Ok(());
    };
    let stream = command.stream(group);
    let history = handler.target_stream(&stream).await?;
    let Some(decided) = decide(group, &history, &command).map_err(stopped)? else {
        return Ok(());
    };
    let loaded = history.last().map_or(0, |event| event.version);
    let context = handler.source_context().await?;
    let event = Decided {
        kind: decided.kind,
        payload: decided.payload,
    };
    handler.append(&context, &stream, loaded, &[event]).await
}
