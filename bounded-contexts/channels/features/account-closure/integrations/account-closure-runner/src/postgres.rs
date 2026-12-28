//! The closure commits in steps and writes to Marketplace and Auth too, so the fact's
//! own transaction only finds out whether there is anything to do. The work runs after
//! that has rolled back, and the fact, applied again, then finds it done.
pub(crate) mod ebay;
mod tcgplayer;

use crate::{REPLAY, Stop, closed_account};
use chase_sets_channels_ebay::{
    closure::{self, Change},
    disconnect::{AUTH, Pairing, Stand, disconnect, stand},
    postgres::CHANNELS,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, steps::Steps},
    recovery::Reset,
};
use std::time::Duration;

/// No account's closure starts later in a pass than this, and no statement of the
/// TCGplayer data's deletion does. One that has started still ends its Connections. What a
/// pass leaves, the next goes on with.
const STARTING: Duration = Duration::from_secs(30);

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(AccountClosure::WHOLE, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(AccountClosure::WHOLE, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(AccountClosure::WHOLE, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(AccountClosure::WHOLE, endpoints, owner, stream).await
}

/// Public so the host's registry reads that this group is a reaction.
pub struct AccountClosure {
    /// The most rows one statement deletes (`batchRows`).
    pub batch_rows: i64,
    /// The most of those statements one closure runs before the next pass goes on
    /// (`maxBatches`).
    pub batches: u32,
}

impl AccountClosure {
    pub const WHOLE: Self = Self {
        batch_rows: 5_000,
        batches: 200,
    };
}

impl Projection for AccountClosure {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay finds each closed account clear.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    const REACTION: bool = true;
    const READS: &'static [&'static str] = &[closure::MARKETPLACE, AUTH];

    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let account = match closed_account(row) {
            Ok(Some(account)) => account,
            Ok(None) => return Ok(()),
            // A throw in the incumbent quarantines the stream on both sides.
            Err(Stop::Poison) => return Err(Error::Handler),
            // A non-object payload the incumbent's page read refuses itself.
            Err(Stop::Data) => return Err(Error::State),
        };
        if ebay::cleared(handler, account).await? && tcgplayer::cleared(handler, account).await? {
            return Ok(());
        }
        Err(handler.defer())
    }

    async fn after_rollback(&self, steps: &mut Steps<'_>, row: &Fact) -> Result<(), Error> {
        let Ok(Some(account)) = closed_account(row) else {
            return Err(Error::State);
        };
        if steps.elapsed() >= STARTING {
            return Err(Error::Database);
        }
        self.close(steps, account, &row.recorded_at).await
    }
}

impl AccountClosure {
    /// Ends the Connections of a closed account and deletes what was kept for them
    /// (`close`). It never calls a marketplace.
    async fn close(&self, steps: &mut Steps<'_>, account: &str, at: &str) -> Result<(), Error> {
        // Commits first, so whatever starts later is refused and whatever started earlier
        // is found below.
        let refuse = async |handler: &mut Handler<'_>| {
            let ebay = !ebay::cleared(handler, account).await?;
            let tcgplayer = !tcgplayer::cleared(handler, account).await?;
            if ebay {
                ebay::refuse(handler, account).await?;
            }
            if tcgplayer {
                tcgplayer::refuse(handler, account, at).await?;
            }
            Ok((ebay, tcgplayer))
        };
        let (ebay, tcgplayer) = steps.on(CHANNELS, refuse).await.map_err(broken)?;
        // A fault in one does not keep the other's data.
        let mut faults = Faults::default();
        if ebay {
            faults.keep(ebay::clear(steps, account).await)?;
        }
        if tcgplayer {
            faults.keep(tcgplayer::clear(steps, account, self).await)?;
        }
        faults.end()
    }
}

/// What went wrong with the parts of one closure so far.
#[derive(Default)]
struct Faults(Option<Error>);

impl Faults {
    /// Only what ends the pass is returned.
    fn keep(&mut self, part: Result<(), Error>) -> Result<(), Error> {
        let Err(error) = part.map_err(broken) else {
            return Ok(());
        };
        if matches!(error, Error::Lease | Error::Drain) {
            return Err(error);
        }
        if error == Error::Handler || self.0.is_none() {
            self.0 = Some(error);
        }
        Ok(())
    }

    /// One that somebody must repair, or else the first, which ends by itself.
    fn end(self) -> Result<(), Error> {
        self.0.map_or(Ok(()), Err)
    }
}

/// A record here that is not what the incumbent writes stays so until somebody repairs
/// it. It blocks this account's stream, so that other accounts' closures go on.
fn broken(error: Error) -> Error {
    match error {
        Error::State => Error::Handler,
        other => other,
    }
}

/// Ends the access of the connectors that are paired with `connections`, and returns
/// their pairings. Auth commits first: what fails after it may leave a pairing whose
/// grant has ended, and doing it again changes nothing.
async fn end_grants(
    steps: &mut Steps<'_>,
    account: &str,
    provider: &str,
    connections: &[String],
) -> Result<Vec<Pairing>, Error> {
    let find = async |handler: &mut Handler<'_>| {
        let mut paired = Vec::new();
        for connection in connections {
            match stand(handler, account, provider, connection).await? {
                (Stand::Refused(_), _) => return Err(Error::Handler),
                (_, pairing) => paired.extend(pairing),
            }
        }
        Ok(paired)
    };
    let paired = steps.on(CHANNELS, find).await?;
    for pairing in &paired {
        let end = async |handler: &mut Handler<'_>| pairing.end_grant(handler).await;
        steps.on(AUTH, end).await?;
    }
    Ok(paired)
}

/// Commits `work`, which ends `connections`, together with their closure.
async fn end(
    steps: &mut Steps<'_>,
    connections: &[String],
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<(), Error>,
) -> Result<(), Error> {
    match closure::attempt(steps, connections, work).await? {
        Change::Kept(()) => Ok(()),
        // Another change holds the Connection, or Marketplace cannot be asked.
        Change::Waits => Err(Error::Database),
        Change::Broken => Err(Error::Handler),
    }
}

/// Disconnects one Connection whose connectors' grants, those of `paired`, have ended.
async fn remove(
    handler: &mut Handler<'_>,
    account: &str,
    provider: &str,
    connection: &str,
    paired: &[Pairing],
) -> Result<(), Error> {
    let (stand, pairing) = stand(handler, account, provider, connection).await?;
    if let Some(pairing) = pairing {
        // One that was made or used since may still have its grant.
        if !paired.contains(&pairing) {
            return Err(Error::Database);
        }
        pairing.close(handler).await?;
    }
    match stand {
        Stand::Ended => Ok(()),
        Stand::Connected(version, credential) => {
            disconnect(handler, account, connection, version, credential.as_deref()).await
        }
        Stand::Refused(_) => Err(Error::Handler),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fault_that_somebody_must_repair_comes_before_one_that_ends_by_itself() {
        let kept = |parts: &[Result<(), Error>]| {
            let mut faults = Faults::default();
            for part in parts {
                faults.keep(*part).unwrap();
            }
            faults.end()
        };
        let waits = Err(Error::Database);
        assert_eq!(kept(&[Ok(()), Ok(())]), Ok(()));
        assert_eq!(kept(&[waits, Ok(())]), waits);
        assert_eq!(kept(&[Ok(()), waits]), waits);
        assert_eq!(kept(&[waits, Err(Error::Handler)]), Err(Error::Handler));
        assert_eq!(kept(&[Err(Error::Handler), waits]), Err(Error::Handler));
        assert_eq!(kept(&[waits, Err(Error::Session)]), waits);
        // A stored record that cannot be read does not get better by itself either.
        assert_eq!(kept(&[waits, Err(Error::State)]), Err(Error::Handler));
    }

    #[test]
    fn a_lost_lease_or_an_unconfirmed_end_stops_the_closure() {
        for stop in [Error::Lease, Error::Drain] {
            assert_eq!(Faults::default().keep(Err(stop)), Err(stop));
        }
    }
}
