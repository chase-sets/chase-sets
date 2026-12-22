use crate::{REPLAY, Stop, account, badged, decide, stream};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Audit, Handler, Projection, append::Decided},
    recovery::Reset,
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(PayoutHoldMigration, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(PayoutHoldMigration, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(PayoutHoldMigration, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(PayoutHoldMigration, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself and retries the second.
        Stop::Data | Stop::Unavailable => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group signals.
pub struct PayoutHoldMigration;
impl Projection for PayoutHoldMigration {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay reads each badge as it now stands, so
    // a hold that already agrees appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(account) = account(row).map_err(stopped)? else {
            return Ok(());
        };
        // Identity's committed stream, read outside this transaction. Whatever
        // fails that read is transient, a gap in its versions included.
        let history = handler.source_stream().await.map_err(|error| match error {
            Error::Handler => Error::Source,
            error => error,
        })?;
        let badged = badged(&history).map_err(stopped)?;
        let stream = stream(account).map_err(stopped)?;
        let history = handler.target_stream(&stream).await?;
        let Some((kind, payload)) = decide(&history, account, badged, &row.id).map_err(stopped)?
        else {
            return Ok(());
        };
        let loaded = history.last().map_or(0, |event| event.version);
        let mut context = handler.source_context().await?;
        context.audit = Audit {
            performed_by_user_id: "usr_settlement_system".into(),
            for_account_id: account.into(),
            tenant_id: context.audit.tenant_id,
        };
        handler
            .append(&context, &stream, loaded, &[Decided { kind, payload }])
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Unavailable] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(PayoutHoldMigration::SIGNALS && !PayoutHoldMigration::REACTION) }
        assert!(PayoutHoldMigration::STREAM_PREFIXES.is_empty());
    }
}
