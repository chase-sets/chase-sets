use crate::{RECORDED, REPLAY, Stop, decide, report, stream};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{
        self, Audit, Handler, Projection,
        append::{Context, Decided},
    },
    recovery::Reset,
};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(TrackingOutcome, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(TrackingOutcome, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(TrackingOutcome, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(TrackingOutcome, endpoints, owner, stream).await
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port renders no
        // stream name for the second.
        Stop::Data | Stop::PackageId => Error::State,
        // The incumbent's dependency wait: the group retries the fact.
        Stop::Waiting => Error::Source,
        Stop::Poison => Error::Handler,
    }
}

/// The tenant and account a stored fact of the package keeps.
const KEPT: &str = "SELECT tenant_id, for_account_id FROM event_store_events WHERE event_id = $1";

/// Whether the event store's own read of the package's stream would fail.
const UNREADABLE: &str = "SELECT EXISTS (SELECT FROM event_store_events WHERE stream_id = $1 \
    AND (jsonb_typeof(payload) <> 'object' OR jsonb_typeof(metadata) NOT IN ('object', 'null')))";

/// The package's whole stream. The incumbent calls a read that fails transient,
/// so its group retries the fact, and lets a gap in the versions quarantine.
async fn package(handler: &Handler<'_>, stream: &str) -> Result<Vec<Fact>, Error> {
    let history = handler.target_stream(stream).await;
    if !matches!(history, Err(Error::Handler)) {
        return history;
    }
    let unreadable = async {
        let statement = handler.prepare(UNREADABLE).await?;
        let rows = handler.query(&statement, &[&stream]).await?;
        let row = rows.first().ok_or(Error::State)?;
        row.try_get::<_, bool>(0).map_err(|_| Error::State)
    };
    match unreadable.await {
        Ok(false) => history,
        // Also when the database refused the read, and so this one.
        _ => Err(Error::Source),
    }
}

/// Public so the host's registry reads that this group signals.
pub struct TrackingOutcome;
impl Projection for TrackingOutcome {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay finds each operation recorded and
    // appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(report) = report(row).map_err(stopped)? else {
            return Ok(());
        };
        let stream = stream(report).map_err(stopped)?;
        let history = package(handler, &stream).await?;
        let Some(outcome) = decide(&history, report).map_err(stopped)? else {
            return Ok(());
        };
        let statement = handler.prepare(KEPT).await?;
        let rows = handler.query(&statement, &[&outcome.dispatch]).await?;
        let [kept] = rows.as_slice() else {
            return Err(Error::State);
        };
        let kept = |column| kept.try_get::<_, String>(column).map_err(|_| Error::State);
        let reported = handler.source_audit().await?;
        // The incumbent passes no trace on.
        let context = Context {
            audit: Audit {
                performed_by_user_id: reported.performed_by_user_id,
                for_account_id: or(kept(1)?, reported.for_account_id),
                tenant_id: or(kept(0)?, reported.tenant_id),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let loaded = history.last().map_or(0, |event| event.version);
        let event = Decided {
            kind: RECORDED,
            payload: outcome.payload,
        };
        handler.append(&context, &stream, loaded, &[event]).await
    }
}

/// `kept || reported`.
fn or(kept: String, reported: String) -> String {
    if kept.is_empty() { reported } else { kept }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Waiting), Error::Source));
        for stall in [Stop::Data, Stop::PackageId] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(TrackingOutcome::SIGNALS && !TrackingOutcome::REACTION) }
        assert!(TrackingOutcome::STREAM_PREFIXES.is_empty());
    }

    #[test]
    fn a_blank_kept_value_falls_back_to_the_reported_one() {
        assert_eq!(or("a".into(), "b".into()), "a");
        assert_eq!(or(String::new(), "b".into()), "b");
    }
}
