use crate::{REPLAY, Stop, command, decide};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(SupportHoldFacts, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(SupportHoldFacts, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(SupportHoldFacts, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(SupportHoldFacts, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // guess what it makes of the second.
        Stop::Data | Stop::Time => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group signals.
pub struct SupportHoldFacts;
impl Projection for SupportHoldFacts {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and a
    // hold already placed or ended appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(command) = command(row).map_err(stopped)? else {
            return Ok(());
        };
        let history = handler.target_stream(&command.stream).await?;
        let Some((kind, payload)) = decide(&history, &command).map_err(stopped)? else {
            return Ok(());
        };
        let loaded = history.last().map_or(0, |event| event.version);
        let context = handler.source_context().await?;
        handler
            .append(
                &context,
                &command.stream,
                loaded,
                &[Decided { kind, payload }],
            )
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Time] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(SupportHoldFacts::SIGNALS && !SupportHoldFacts::REACTION) }
        assert!(SupportHoldFacts::STREAM_PREFIXES.is_empty());
    }
}
