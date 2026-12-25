use crate::{
    Case, DELIVERY_REPLAY, Decision, Delivery, Group, OPENING_REPLAY, Report, Stop, fold, record,
    report, response,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
};

/// `getFeedbackCaseStreamId`.
pub(crate) const CASE_STREAM: &str =
    "SELECT stream_id FROM customer_feedback_feedback_cases WHERE case_id = $1";

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Opening => postgres::run_once(CaseOpening, endpoints, owner).await,
        Group::Delivery => postgres::run_once(DeliveryRecording, endpoints, owner).await,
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
        Group::Opening => postgres::run_fenced(CaseOpening, endpoints, owner).await,
        Group::Delivery => postgres::run_fenced(DeliveryRecording, endpoints, owner).await,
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
        Group::Opening => postgres::recover_fenced(CaseOpening, endpoints, owner, request).await,
        Group::Delivery => {
            postgres::recover_fenced(DeliveryRecording, endpoints, owner, request).await
        }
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
        Group::Opening => postgres::retry_fenced(CaseOpening, endpoints, owner, stream).await,
        Group::Delivery => {
            postgres::retry_fenced(DeliveryRecording, endpoints, owner, stream).await
        }
    }
}

fn stopped(stop: Stop) -> Error {
    match stop {
        // The incumbent stalls on the first itself, and this port does not
        // decide the other.
        Stop::Data | Stop::Shape => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct CaseOpening;
impl Projection for CaseOpening {
    const REPLAY: Replay = OPENING_REPLAY;
    // context.json: replay-only. A replay dispatches each command again, and a
    // case that is open, or already protected, appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(response) = response(row).map_err(stopped)? else {
            return Ok(());
        };
        let stream = response.stream();
        let (case, loaded) = load(handler, &stream).await?;
        if response.redacted {
            let decided = response.redact(case.as_ref()).map_err(stopped)?;
            return append(handler, &stream, loaded, None, decided).await;
        }
        if !response.opens(case.as_ref()).map_err(stopped)? {
            return Ok(());
        }
        let account = handler.source_audit().await?.for_account_id;
        let id = handler.mint("fbcase").await?;
        let decided = response.open(&id, &account).map_err(stopped)?;
        append(handler, &stream, loaded, None, decided).await
    }
}

/// Public so the host's registry reads that this group is a reaction.
pub struct DeliveryRecording;
impl Projection for DeliveryRecording {
    const REPLAY: Replay = DELIVERY_REPLAY;
    // context.json: replay-only. A replay dispatches each command again.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match report(row).map_err(stopped)? {
            None => Ok(()),
            Some(Report::Case { id, purpose, data }) => {
                let lookup = handler.prepare(CASE_STREAM).await?;
                let rows = handler.query(&lookup, &[&id]).await?;
                // The incumbent throws on a case its page does not have.
                let row = rows.first().ok_or(Error::Handler)?;
                let stream: String = row.try_get(0).map_err(|_| Error::State)?;
                let (case, loaded) = load(handler, &stream).await?;
                let decided = record(purpose, data, case.as_ref()).map_err(stopped)?;
                append(handler, &stream, loaded, None, decided).await
            }
            Some(Report::Digest {
                stream,
                occurred,
                event,
            }) => {
                // The incumbent appends to a stream with no events and ignores
                // the conflict on one that has some.
                if !handler.target_stream(&stream).await?.is_empty() {
                    return Ok(());
                }
                append(handler, &stream, 0, occurred, vec![event]).await
            }
        }
    }
}

/// Whether a follow-up's notification may still be sent, on a transaction of
/// Customer Feedback's own. Not for a case its page does not have.
/// `Error::Handler` is what the incumbent's guard throws on, which fails that
/// delivery alone.
pub async fn deliverable(
    handler: &Handler<'_>,
    case: &str,
    delivery: Delivery<'_>,
) -> Result<bool, Error> {
    let lookup = handler.prepare(CASE_STREAM).await?;
    let rows = handler.query(&lookup, &[&case]).await?;
    let Some(row) = rows.first() else {
        return Ok(false);
    };
    let stream: String = row.try_get(0).map_err(|_| Error::State)?;
    match load(handler, &stream).await?.0 {
        Some(case) => delivery.allowed(&case).map_err(stopped),
        None => Ok(false),
    }
}

/// A case and the version its stream was read at.
async fn load(handler: &Handler<'_>, stream: &str) -> Result<(Option<Case>, i64), Error> {
    let history = handler.target_stream(stream).await?;
    let case = fold(&history).map_err(stopped)?;
    Ok((case, history.last().map_or(0, |event| event.version)))
}

async fn append(
    handler: &mut Handler<'_>,
    stream: &str,
    loaded: i64,
    occurred: Option<&str>,
    decided: Vec<Decision>,
) -> Result<(), Error> {
    if decided.is_empty() {
        return Ok(());
    }
    let context = handler.source_context().await?;
    let events: Vec<_> = decided
        .into_iter()
        .map(|event| Decided {
            kind: event.kind,
            payload: event.payload,
        })
        .collect();
    handler
        .append_at(&context, stream, loaded, occurred, &events)
        .await
}
