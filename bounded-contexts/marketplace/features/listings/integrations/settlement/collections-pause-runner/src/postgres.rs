use crate::{DISABLED, REPLAY, Stop, command, decide};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Audit, Handler, Projection,
        append::{Attempt, Context, Decided, now},
    },
    recovery::Reset,
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(CollectionsPause, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(CollectionsPause, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(CollectionsPause, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(CollectionsPause, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Data => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group signals.
pub struct CollectionsPause;
impl Projection for CollectionsPause {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay dispatches each command again. One
    // that appended finds its own events and appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(command) = command(row).map_err(stopped)? else {
            return Ok(());
        };
        let history = handler.target_stream(&command.stream).await?;
        let attempt = Attempt {
            prefix: command.prefix(),
            metadata: command.metadata(),
        };
        let stamped = handler
            .stamped(&command.stream, &history, &attempt.prefix)
            .await?;
        let Some(payload) = decide(&history, &stamped, &command, &now()?).map_err(stopped)? else {
            return Ok(());
        };
        let loaded = history.last().map_or(0, |event| event.version);
        // `marketplaceSystemContext`: the fact's own tenant, audit and trace
        // are left behind.
        let context = Context {
            audit: Audit {
                performed_by_user_id: "usr_marketplace_system".into(),
                for_account_id: command.account,
                tenant_id: "tnt_marketplace_system".into(),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let kind = DISABLED;
        handler
            .append_attempt(
                &context,
                &command.stream,
                loaded,
                &attempt,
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
        assert!(matches!(stopped(Stop::Data), Error::State));
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(CollectionsPause::SIGNALS && !CollectionsPause::REACTION) }
        assert!(CollectionsPause::STREAM_PREFIXES.is_empty());
    }
}
