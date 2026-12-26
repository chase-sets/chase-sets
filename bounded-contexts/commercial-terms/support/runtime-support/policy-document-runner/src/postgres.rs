use crate::{
    EVENT_TYPES, PRIOR_SQL, Prior, REPLAY, STREAM_PREFIXES, Stop, document, names_actor, revises,
};
use chase_sets_platform_policy_projection_runner::{plan_document, postgres::write};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};

/// Source and target are Commercial Terms' own database; control holds the lease.
pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(Documents, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(Documents, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(Documents, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(Documents, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Data | Stop::Unported => Error::State,
        Stop::Poison => Error::Handler,
    }
}

struct Documents;
impl Projection for Documents {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only; a document row moves only to a higher stream
    // version.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const STREAM_PREFIXES: &'static [&'static str] = &STREAM_PREFIXES;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        if !EVENT_TYPES.contains(&row.kind.as_str()) {
            return Ok(());
        }
        let prior = match revises(row).map_err(stopped)? {
            Some(document) => prior(handler, document).await?,
            None => None,
        };
        let appender = if names_actor(row) {
            None
        } else {
            Some(handler.source_audit().await?.performed_by_user_id)
        };
        let fact = document(row, prior.as_ref(), appender.as_deref()).map_err(stopped)?;
        // The incumbent applies what the plan refuses: stall the group rather
        // than quarantine the stream.
        let statements = plan_document(&fact)
            .map_err(|_| Error::State)?
            .ok_or(Error::State)?;
        write(handler, &statements).await
    }
}

/// The document a revision of the older shape is of, as this transaction sees it.
async fn prior(handler: &Handler<'_>, document: &str) -> Result<Option<Prior>, Error> {
    let statement = handler.prepare(PRIOR_SQL).await?;
    let rows = handler.query(&statement, &[&document]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let value: String = row.try_get(0).map_err(|_| Error::State)?;
    Ok(Some(Prior {
        value: serde_json::from_str(&value).map_err(|_| Error::State)?,
        policy_key: row.try_get(1).map_err(|_| Error::State)?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stop in [Stop::Data, Stop::Unported] {
            assert!(matches!(stopped(stop), Error::State));
        }
    }

    #[test]
    fn the_group_reads_every_stream_that_keeps_a_document() {
        assert_eq!(Documents::STREAM_PREFIXES, STREAM_PREFIXES);
        const { assert!(!Documents::REACTION && !Documents::SIGNALS) }
    }
}
