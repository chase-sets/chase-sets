//! One pass of `channels.ebay-listing-photos`: photos for the seller who waits longest
//! (`processListingPhotos`).
use chase_sets_channels_ebay::postgres::CHANNELS;
use chase_sets_channels_ebay_listing_check_runner::postgres::Pass;
use chase_sets_channels_ebay_listing_label_runner::postgres::reading::{Halt, on};
pub use chase_sets_marketplace_listing_photos::studio::{
    BucketSettings, Settings as StudioSettings, Studio,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Steps, run_steps_fenced},
};
use fetch::Servers;
use std::{
    num::NonZeroU32,
    sync::{Mutex, OnceLock, PoisonError},
    time::{Duration, Instant},
};

pub(crate) mod bring;
pub(crate) mod fetch;
pub(crate) mod slabs;
pub(crate) mod store;

/// The database a pass works in beside Channels' own, for the drafts and their photos.
pub const FURTHER: &[&str] = &["marketplace"];

/// Public so the host's registry reads its schedule.
pub struct ListingPhotos;

impl ListingPhotos {
    pub const SCHEDULE: Schedule = Schedule {
        name: "job:channels.ebay-listing-photos.lane-1",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // The last photo is begun long before. The host cuts a pass off at 75 seconds.
        pass_timeout: Duration::from_secs(70),
    };
}

/// `forgetMs`: how long nothing is forgotten once something was.
pub(crate) const FORGET: Duration = Duration::from_secs(600);

/// How photos are read, made and kept.
pub(crate) struct Photos {
    pub servers: Servers,
    pub studio: Studio,
}

/// None inside where sellers may not bring photos in.
static PHOTOS: OnceLock<Option<Photos>> = OnceLock::new();

/// Set once by the host, before the first pass. Without a studio eBay is not read, and a pass
/// only forgets what no longer belongs to a connection or a card, and old results.
/// `stand_in` answers for eBay's picture servers in a fixture, and is on this machine. False
/// for one on another machine, or if this was already set.
pub fn enable(studio: Option<Studio>, stand_in: Option<&str>) -> bool {
    let Some(servers) = Servers::new(stand_in) else {
        return false;
    };
    let photos = studio.map(|studio| Photos { servers, studio });
    PHOTOS.set(photos).is_ok()
}

/// What this process keeps from one pass to the next. A process that ends loses it, and the
/// cards are taken up again once their lease is over.
struct Between {
    forgotten: Option<Instant>,
    work: Option<bring::Work>,
}

static BETWEEN: Mutex<Between> = Mutex::new(Between {
    forgotten: None,
    work: None,
});

fn between<T>(of: impl FnOnce(&mut Between) -> T) -> T {
    of(&mut BETWEEN.lock().unwrap_or_else(PoisonError::into_inner))
}

/// One leased pass of `channels.ebay-listing-photos`. The host says how photos are made and kept
/// (`enable`), and names the eBay application and keyring (`chase_sets_channels_ebay::keep`) and
/// the database of `marketplace`, before the first.
///
/// Of the pass it returns, `due` counts the seller whose cards it took up or went on with, `ran`
/// one that no database failure stopped and `acted` one for whom a photo came in.
pub async fn run_listing_photos(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let photos = PHOTOS.get().ok_or(Error::Session)?;
    let Some(ebay) = &custody.ebay else {
        return Ok(JobPass::NotDue.into());
    };
    let work = async |steps: &mut Steps<'_>| {
        // Left out until this pass is known to have ended well.
        let kept = between(|between| between.work.take());
        let pass = Pass::new(custody, ebay, steps);
        let last = between(|between| between.forgotten);
        if last.is_none_or(|last| last.elapsed() >= FORGET) {
            on(&pass, async |handler: &mut Handler<'_>| {
                Ok(store::forget(handler).await?)
            })
            .await
            .map_err(Halt::error)?;
            between(|between| between.forgotten = Some(Instant::now()));
        }
        let left = match photos {
            Some(photos) => bring::work(&pass, photos, kept).await?,
            None => None,
        };
        let done = pass.done()?;
        if !done.failed.is_empty() {
            steps.complete_as(Completion::Skip);
        }
        between(|between| between.work = left);
        Ok(done)
    };
    let schedule = &ListingPhotos::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}
