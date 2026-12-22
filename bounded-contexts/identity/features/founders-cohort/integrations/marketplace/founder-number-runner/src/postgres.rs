use crate::{ASSIGNED, CLAIMED, COHORT, REPLAY, Stop, command};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};

/// `lockEligibilityScopes`, held until the group's transaction ends.
const SCOPE_LOCK: &str = "SELECT 1 FROM pg_advisory_xact_lock(hashtextextended($1, 7168))";

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(FounderNumber, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(FounderNumber, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(FounderNumber, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(FounderNumber, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // evaluate the second.
        Stop::Data | Stop::Unported => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct FounderNumber;
impl Projection for FounderNumber {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and an
    // account that holds its number and its badge appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(command) = command(row).map_err(stopped)? else {
            return Ok(());
        };
        let context = handler.source_context().await?;
        // The lock every Identity command on this account takes, so the history
        // read here is the one the badge is appended to.
        if let Some(scope) = command.scope(&context.audit.tenant_id) {
            let lock = handler.prepare(SCOPE_LOCK).await?;
            handler.query(&lock, &[&js::stringify(&scope)]).await?;
        }
        let stream = command.stream();
        let history = handler.target_stream(&stream).await?;
        let Some(account) = command.founder(&history).map_err(stopped)? else {
            return Ok(());
        };
        let cohort = handler.target_stream(COHORT).await?;
        let Some(decision) = command.decide(&account, &cohort).map_err(stopped)? else {
            return Ok(());
        };
        for (stream, loaded, kind, payload) in [
            (COHORT, cohort.len(), CLAIMED, decision.claimed),
            (stream.as_str(), history.len(), ASSIGNED, decision.assigned),
        ] {
            let Some(payload) = payload else { continue };
            let loaded = i64::try_from(loaded).map_err(|_| Error::State)?;
            handler
                .append(&context, stream, loaded, &[Decided { kind, payload }])
                .await?;
        }
        Ok(())
    }
}
