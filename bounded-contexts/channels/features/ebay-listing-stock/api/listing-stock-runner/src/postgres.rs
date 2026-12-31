//! One pass of `channels.ebay-listing-stock`: the list a seller has waited longest for
//! (`processStockLists`).
use chase_sets_channels_ebay::postgres::CHANNELS;
use chase_sets_channels_ebay_listing_check_runner::postgres::Pass;
use chase_sets_channels_ebay_listing_label_runner::postgres::reading::{Halt, on};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Steps, run_steps_fenced},
};
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};

pub(crate) mod read;
pub(crate) mod store;

/// Public so the host's registry reads its schedule.
pub struct ListingStock;

impl ListingStock {
    pub const SCHEDULE: Schedule = Schedule {
        name: "job:channels.ebay-listing-stock.lane-1",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // eBay's listings are read until 60 seconds. The host cuts a pass off at 75.
        pass_timeout: Duration::from_secs(70),
    };
}

static ENABLED: OnceLock<bool> = OnceLock::new();

/// Set once by the host, before the first pass. Off, eBay is not read, and a pass only forgets
/// what no longer belongs to a connection and old results. False if it was already set.
pub fn enable(on: bool) -> bool {
    ENABLED.set(on).is_ok()
}

/// One leased pass of `channels.ebay-listing-stock`. The host says whether sellers may ask for
/// a list (`enable`), and names the eBay application and keyring
/// (`chase_sets_channels_ebay::keep`), before the first.
///
/// Of the pass it returns, `due` counts the list it took up, `ran` one that no database
/// failure stopped and `acted` one the seller can now choose from.
pub async fn run_listing_stock(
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
        if enabled {
            read::work(&pass).await?;
        }
        let done = pass.done()?;
        if !done.failed.is_empty() {
            steps.complete_as(Completion::Skip);
        }
        Ok(done)
    };
    let schedule = &ListingStock::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}
