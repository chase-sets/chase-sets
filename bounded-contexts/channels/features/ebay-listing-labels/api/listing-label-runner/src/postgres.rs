//! One pass of `channels.ebay-listing-labels`: the run or the look that has waited longest
//! (`processListingLabels`).
use crate::Reason;
use chase_sets_channels_ebay::postgres::CHANNELS;
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal,
    postgres::{Pass, Stop, budget, state},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Steps, run_steps_fenced},
};
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};

mod look;
mod read;
pub(crate) mod run;
pub(crate) mod store;

/// The database a pass reads beside Channels' own, for the hold of a seller who is
/// switching over.
pub const FURTHER: &[&str] = &["inventory"];

/// eBay's listings are read until the pass is this old, as long as the incumbent takes.
pub(crate) const READ: Duration = Duration::from_secs(60);

/// Public so the host's registry reads its schedule.
pub struct ListingLabels;

impl ListingLabels {
    pub const SCHEDULE: Schedule = Schedule {
        name: "job:channels.ebay-listing-labels.lane-1",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // What eBay is asked ends sooner. The host cuts a pass off at 75 seconds.
        pass_timeout: Duration::from_secs(70),
    };
}

static ENABLED: OnceLock<bool> = OnceLock::new();

/// Set once by the host, before the first pass. Off, no list is read for a seller and nothing
/// is sent, while files and labels already sent are still followed to the end. False if it was
/// already set.
pub fn enable(on: bool) -> bool {
    ENABLED.set(on).is_ok()
}

/// One leased pass of `channels.ebay-listing-labels`. The host says whether labels are on
/// (`enable`), and names the eBay application and keyring
/// (`chase_sets_channels_ebay::keep`) and the database of `inventory`, before the first.
///
/// Of the pass it returns, `due` counts the run or the look it took up, `ran` those that no
/// database failure stopped and `acted` those that came to something.
pub async fn run_listing_labels(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let enabled = *ENABLED.get().ok_or(Error::Session)?;
    let Some(ebay) = &custody.ebay else {
        return Ok(JobPass::NotDue.into());
    };
    let work = async |steps: &mut Steps<'_>| {
        let pass = Pass::new(custody, ebay, steps);
        on(&pass, async |handler: &mut Handler<'_>| {
            Ok(store::forget(handler).await?)
        })
        .await
        .map_err(Halt::error)?;
        // A run first: a look can wait.
        if !run::work(&pass, enabled).await? {
            look::work(&pass).await?;
        }
        let done = pass.done()?;
        if !done.failed.is_empty() {
            steps.complete_as(Completion::Skip);
        }
        Ok(done)
    };
    let schedule = &ListingLabels::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

/// Why a run or a look does not go on.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Halt {
    /// For a reason the seller may be told.
    For(Reason),
    /// Another worker took the run, or its connection ended, so nothing more may happen in
    /// its name.
    Lost,
    Failed(Error),
}

impl Halt {
    /// What it is where neither a seller nor another worker can be the cause.
    fn error(self) -> Error {
        match self {
            Self::Failed(error) => error,
            Self::For(_) | Self::Lost => Error::State,
        }
    }
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

impl From<Reason> for Halt {
    fn from(reason: Reason) -> Self {
        Self::For(reason)
    }
}

impl From<Refusal> for Halt {
    fn from(refusal: Refusal) -> Self {
        Self::For(match refusal {
            Refusal::CredentialNotCurrent | Refusal::InvalidSelection => Reason::Access,
            _ => Reason::Incomplete,
        })
    }
}

impl From<Stop> for Halt {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Refused(refusal) => refusal.into(),
            Stop::Failed(error) => error.into(),
        }
    }
}

/// One transaction in Channels, which writes nothing where `work` halts.
async fn on<T>(
    pass: &Pass<'_, '_>,
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
) -> Result<T, Halt> {
    let mut halted = None;
    let done = pass.on(keeping(work, &mut halted)).await;
    done.map_err(|stop| halted.unwrap_or_else(|| stop.into()))
}

/// `on` for what eBay was told already, or for giving back what was claimed: done even where
/// the job's lease was lost meanwhile. Every change of a run asks that the run is still held.
async fn settle<T>(
    pass: &Pass<'_, '_>,
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
) -> Result<T, Halt> {
    let mut halted = None;
    let done = pass.settle(keeping(work, &mut halted)).await;
    done.map_err(|stop| halted.unwrap_or_else(|| stop.into()))
}

/// `work` with why it halted kept aside, so that its transaction rolls back.
fn keeping<T>(
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
    halted: &mut Option<Halt>,
) -> impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop> {
    async |handler: &mut Handler<'_>| {
        work(handler).await.map_err(|halt| match halt {
            Halt::Failed(error) => Stop::Failed(error),
            halt => {
                *halted = Some(halt);
                Stop::Refused(Refusal::Incomplete)
            }
        })
    }
}

/// The seller's setup and last listing check, whose binding stays locked until the
/// transaction ends. The seller has to renew something where there is none.
async fn standing(
    pass: &Pass<'_, '_>,
    handler: &Handler<'_>,
    (account, connection): (&str, &str),
) -> Result<state::State, Halt> {
    let state = state::read(pass, handler, account, connection).await;
    state.map_err(|stop| match stop {
        Stop::Refused(_) => Reason::Access.into(),
        Stop::Failed(error) => error.into(),
    })
}

/// Reserves the calls of one read of a seller's listings. Labels have their own small number
/// of reads a day, so they never use up the checks a seller asks for. The calls still count
/// toward what all sellers together may ask of eBay.
async fn reserve(handler: &Handler<'_>, binding: &str) -> Result<String, Halt> {
    let name = format!("labels:{binding}");
    let reserved = budget::reserve(handler, &name, crate::labels::READS_PER_DAY).await?;
    reserved.map_err(|spent| match spent {
        budget::Spent::App => Reason::AppDaily.into(),
        budget::Spent::Seller => Reason::SellerDaily.into(),
    })
}
