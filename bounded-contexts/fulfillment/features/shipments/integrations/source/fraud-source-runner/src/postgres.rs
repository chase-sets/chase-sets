use crate::{Planned, REPLAY, plan};
use chase_sets_fulfillment_order_source_runner::postgres::{cancel, run, stopped};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(FraudSources, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(FraudSources, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(FraudSources, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(FraudSources, endpoints, owner, stream).await
}

/// Public so the host's registry reads that this group signals.
pub struct FraudSources;
impl Projection for FraudSources {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay leaves each hold as it is, by its
    // version guard, and a shipment already cancelled or in conflict appends
    // nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handlers also append, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match plan(row).map_err(stopped)? {
            None => Ok(()),
            Some(Planned::Write(statement)) => run(handler, &statement).await.map(drop),
            Some(Planned::Warning(warning)) => {
                // An order that throws takes the others' events back with it.
                for signal in warning.cancels() {
                    cancel(handler, &signal).await?;
                }
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(FraudSources::SIGNALS && !FraudSources::REACTION) }
        assert!(FraudSources::STREAM_PREFIXES.is_empty());
    }
}
