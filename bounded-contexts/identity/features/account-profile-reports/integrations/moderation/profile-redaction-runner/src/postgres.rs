use crate::{HISTORY_MAX, REPLAY, Stop, command, decide};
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
const HEAD: &str = "SELECT current_version::int8 FROM event_store_streams WHERE stream_id = $1";
const FOREIGN: &str = "SELECT EXISTS (SELECT 1 FROM event_store_events WHERE stream_id = $1 AND tenant_id IS DISTINCT FROM $2)";

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(ProfileRedaction, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(ProfileRedaction, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(ProfileRedaction, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(ProfileRedaction, endpoints, owner, stream).await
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
pub struct ProfileRedaction;
impl Projection for ProfileRedaction {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and a
    // redaction the account already records appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(command) = command(row).map_err(stopped)? else {
            return Ok(());
        };
        let context = handler.source_context().await?;
        if command.operator != context.audit.performed_by_user_id {
            return Ok(());
        }
        let tenant = &context.audit.tenant_id;
        let stream = command.stream();
        // The lock every Identity command on this account takes, so the history
        // read here is the one the events are appended to.
        let lock = handler.prepare(SCOPE_LOCK).await?;
        let scope = js::stringify(&command.scope(tenant));
        handler.query(&lock, &[&scope]).await?;
        let head = handler.prepare(HEAD).await?;
        let head = match handler.query(&head, &[&stream]).await?.first() {
            Some(row) => row.try_get(0).map_err(|_| Error::State)?,
            None => 0_i64,
        };
        // The incumbent refuses a longer history, and one its head disagrees with.
        if head > HISTORY_MAX {
            return Err(Error::Handler);
        }
        let history = handler.target_stream(&stream).await?;
        if history.len() as i64 != head {
            return Err(Error::Handler);
        }
        let foreign = handler.prepare(FOREIGN).await?;
        let foreign = handler.query(&foreign, &[&stream, tenant]).await?;
        let foreign = foreign
            .first()
            .and_then(|row| row.try_get(0).ok())
            .ok_or(Error::State)?;
        let decided: Vec<Decided> = decide(&history, foreign, &command)
            .map_err(stopped)?
            .into_iter()
            .map(|event| Decided {
                kind: event.kind,
                payload: event.payload,
            })
            .collect();
        handler.append(&context, &stream, head, &decided).await
    }
}
