//! One pass of `channels.ebay-listing-labels`: the run or the look that has waited longest
//! (`processListingLabels`).
use chase_sets_channels_ebay::postgres::CHANNELS;
use chase_sets_channels_ebay_listing_check_runner::postgres::{Pass, budget};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Steps, run_steps_fenced},
};
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};

mod look;
mod read;
pub mod reading;
pub(crate) mod run;
pub(crate) mod store;

pub(crate) use reading::{Halt, READ, on, settle, standing};

/// The database a pass reads beside Channels' own, for the hold of a seller who is
/// switching over.
pub const FURTHER: &[&str] = &["inventory"];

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

/// Reserves the calls of one read of a seller's listings for labels.
async fn reserve(handler: &Handler<'_>, binding: &str) -> Result<String, Halt> {
    let name = format!("labels:{binding}");
    reading::reserve(handler, &name, crate::labels::READS_PER_DAY, budget::CALLS).await
}
