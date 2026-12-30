use crate::{
    Decision, Group, RECOVER_REPLAY, RESERVE_REPLAY, Reserve, Stop, asked, recovered, stream,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Decided},
    recovery::Reset,
    time::input_may_follow,
};

/// `getProtectionReservePoolBalance`.
const FUNDED: &str = "SELECT COALESCE(
       SUM(CASE WHEN fact_kind = 'contribution' THEN protection_amount ELSE -protection_amount END),
       0
     )::text AS funded_amount
     FROM settlement_protection_reserve_facts";
/// What the recovery reads of `getProtectionCoverageByRemedy`.
const COVERAGE: &str = "SELECT coverage_id, status
     FROM settlement_protection_coverage
     WHERE remedy_id = $1
     ORDER BY reserved_at DESC
     LIMIT 1";
/// Whether the remedy's coverage was refused, so that no row will follow.
pub(crate) const REJECTION: &str = "SELECT remedy_id
                 FROM settlement_protection_coverage_rejections
                 WHERE remedy_id = $1
                 LIMIT 1";

pub async fn run_once(
    group: Group,
    endpoints: Endpoints<'_>,
    owner: &str,
) -> Result<Receipt, Error> {
    match group {
        Group::Reserve => postgres::run_once(CoverageReserve, endpoints, owner).await,
        Group::Recover => postgres::run_once(CoverageRecovery, endpoints, owner).await,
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
        Group::Reserve => postgres::run_fenced(CoverageReserve, endpoints, owner).await,
        Group::Recover => postgres::run_fenced(CoverageRecovery, endpoints, owner).await,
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
        Group::Reserve => {
            postgres::recover_fenced(CoverageReserve, endpoints, owner, request).await
        }
        Group::Recover => {
            postgres::recover_fenced(CoverageRecovery, endpoints, owner, request).await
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
        Group::Reserve => postgres::retry_fenced(CoverageReserve, endpoints, owner, stream).await,
        Group::Recover => postgres::retry_fenced(CoverageRecovery, endpoints, owner, stream).await,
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

/// Public so the host's registry reads that this group signals.
pub struct CoverageReserve;
impl Projection for CoverageReserve {
    const REPLAY: Replay = RESERVE_REPLAY;
    // context.json: replay-only. A replay asks for each coverage again, and one
    // already reserved on the same terms appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handler appends, not a
    // reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(asked) = asked(row).map_err(stopped)? else {
            return Ok(());
        };
        let funded = funded(handler).await?;
        let stream = stream(&asked.currency.as_str().into()).map_err(stopped)?;
        command(handler, &stream, |reserve| reserve.reserve(&asked, &funded)).await
    }
}

/// Public so the host's registry reads that this group signals.
pub struct CoverageRecovery;
impl Projection for CoverageRecovery {
    const REPLAY: Replay = RECOVER_REPLAY;
    // context.json: replay-only. A replay posts each value again, and one
    // already posted on the same terms appends nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(remedy) = recovered(row).map_err(stopped)? else {
            return Ok(());
        };
        let lookup = handler.prepare(COVERAGE).await?;
        let rows = handler.query(&lookup, &[&remedy]).await?;
        // The incumbent throws until the remedy's coverage has settled. A recent value
        // waits for that meanwhile, unless the coverage was refused or has ended.
        let Some(found) = rows.first() else {
            let refusal = handler.prepare(REJECTION).await?;
            let refused = !handler.query(&refusal, &[&remedy]).await?.is_empty();
            return Err(unsettled(!refused, &row.recorded_at));
        };
        let coverage: String = found.try_get(0).map_err(|_| Error::State)?;
        let status: String = found.try_get(1).map_err(|_| Error::State)?;
        if status != "settled" {
            return Err(unsettled(status == "reserved", &row.recorded_at));
        }
        let stream = stream(&row.payload["currencyCode"]).map_err(stopped)?;
        command(handler, &stream, |reserve| reserve.recover(row, &coverage)).await
    }
}

/// Why a value is not posted: its coverage may still settle, or it is refused.
fn unsettled(may_settle: bool, recorded_at: &str) -> Error {
    if may_settle && input_may_follow(recorded_at) {
        Error::Source
    } else {
        Error::Handler
    }
}

async fn funded(handler: &Handler<'_>) -> Result<String, Error> {
    let statement = handler.prepare(FUNDED).await?;
    let rows = handler.query(&statement, &[]).await?;
    let row = rows.first().ok_or(Error::State)?;
    row.try_get(0).map_err(|_| Error::State)
}

/// Loads the reserve, decides, and appends what was decided with the applied
/// fact's tenant, audit and trace.
pub async fn command(
    handler: &mut Handler<'_>,
    stream: &str,
    decide: impl FnOnce(&Reserve<'_>) -> Result<Option<Decision>, Stop>,
) -> Result<(), Error> {
    let history = handler.target_stream(stream).await?;
    let reserve = Reserve::fold(&history).map_err(stopped)?;
    let Some(Decision { kind, payload }) = decide(&reserve).map_err(stopped)? else {
        return Ok(());
    };
    let loaded = history.last().map_or(0, |event| event.version);
    let context = handler.source_context().await?;
    handler
        .append(&context, stream, loaded, &[Decided { kind, payload }])
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Shape] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn only_a_recent_value_waits_for_a_coverage_that_may_settle() {
        let (old, new) = ("2020-01-01T00:00:00.000Z", "9999-01-01T00:00:00.000Z");
        assert_eq!(unsettled(true, new), Error::Source);
        for (may_settle, recorded_at) in [(true, old), (false, new), (false, old)] {
            assert_eq!(unsettled(may_settle, recorded_at), Error::Handler);
        }
    }

    #[test]
    fn the_refusal_is_read_with_the_incumbent_statement() {
        let index = include_str!("../../../../../index.ts").replace('\r', "");
        assert_eq!(index.matches(REJECTION).count(), 1);
    }

    #[test]
    fn they_signal_and_are_not_reactions() {
        const { assert!(CoverageReserve::SIGNALS && !CoverageReserve::REACTION) }
        const { assert!(CoverageRecovery::SIGNALS && !CoverageRecovery::REACTION) }
        assert!(CoverageReserve::STREAM_PREFIXES.is_empty());
        assert!(CoverageRecovery::STREAM_PREFIXES.is_empty());
    }
}
