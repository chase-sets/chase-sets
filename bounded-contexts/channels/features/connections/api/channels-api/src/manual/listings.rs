//! Puts back on sale what an ended run of a seller's still holds paused: `offerListingsBack`.

use super::{
    Said,
    end::{Theirs, acting},
    run::Run,
};
use crate::{closing::MARKETPLACE, read_on};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_event_store::{Client, DbError, Pool};
use chase_sets_marketplace_inbound_clamp_releaser::Run as Held;
use chase_sets_marketplace_inbound_clamp_releaser::postgres::{Clamp, clamps, held_by, put_back};
use chase_sets_owner_writes::{Failure, Finished, OwnerWrite};
use chase_sets_projection_runner::postgres::{Error, Handler, append::Context, steps::Fault};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

/// Whether the run held any listing at all.
pub const PAUSED: &str = "SELECT 1 FROM channels_manual_sync_clamp_status WHERE run_id=$1 AND connection_id=$2 AND account_id=$3";
pub const STATUS: &str = "UPDATE channels_manual_sync_clamp_status
        SET state=$4,run_revision=$5,requested_listing_count=$6,affected_listing_count=$7,updated_at=now()
      WHERE run_id=$1 AND connection_id=$2 AND account_id=$3 AND run_revision <= $5";
/// After this long no further listing is begun, so that the caller has their answer in time.
pub const UNTIL: Duration = Duration::from_secs(12);

/// A run at one revision, and the listings it is over.
pub struct Ended {
    revision: i64,
    listings: Vec<String>,
}

impl Ended {
    pub fn of(run: &Run) -> Result<Self, Failed> {
        let listings = run.members().iter();
        let listings = listings.map(|member| member["listingId"].as_str().map(str::to_owned));
        let listings = listings.collect::<Option<_>>();
        Ok(Self {
            revision: run.revision()?,
            listings: listings.ok_or_else(rows::unread)?,
        })
    }

    pub fn listings(&self) -> &[String] {
        &self.listings
    }
}

/// Why it stopped. What is still paused stays on record, and the seller can ask for it again.
pub enum Stop {
    /// The predicates that were still reserved.
    Unsettled(Vec<String>),
    /// This listing could not be decided on.
    Listing,
    Ends,
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Conflict(_) => Self::Listing,
            _ => Self::Ends,
        }
    }
}

impl From<DbError> for Stop {
    fn from(_: DbError) -> Self {
        Self::Ends
    }
}

impl From<Failed> for Stop {
    fn from(_: Failed) -> Self {
        Self::Ends
    }
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        match Fault::from(error) {
            Fault::Failed(_) => Self::Listing,
            Fault::Ends(_) => Self::Ends,
        }
    }
}

/// What each transaction on Marketplace is about, which work on a thread of its own keeps for itself.
pub struct Job {
    pub context: Context,
    pub account: String,
    connection: String,
    run: String,
    pub listings: Vec<String>,
}

impl Job {
    pub fn of(of: Theirs<'_>, context: Context, listings: Vec<String>) -> Self {
        Self {
            context,
            account: of.which.account.to_owned(),
            connection: of.which.id.to_owned(),
            run: of.run.to_owned(),
            listings,
        }
    }

    pub fn run(&self) -> Held<'_> {
        Held {
            account: &self.account,
            connection: &self.connection,
            id: &self.run,
        }
    }
}

/// `offerListingsBack`, for a request that has been at it since `began`.
pub async fn offer_back(of: Theirs<'_>, ended: Ended, began: Instant) {
    let _ = put_listings_back(of, ended, began).await;
}

/// `putListingsBack`
async fn put_listings_back(of: Theirs<'_>, ended: Ended, began: Instant) -> Result<(), Stop> {
    let ids = [of.run, of.which.id, of.which.account];
    let mut session = of.db.session().await?;
    let paused = read_on(&mut session, PAUSED, &Said::all(&ids.map(Said::from))).await?;
    drop(session);
    if paused.is_empty() {
        return Ok(());
    }
    let job = Arc::new(Job::of(of, acting(of.context), ended.listings));
    let held = marketplace(of.marketplace, &job, async |handler, job| {
        let run = job.run();
        if !run.takes(&job.listings) {
            return Ok(None);
        }
        clamps(handler, &run, &job.listings).await
    });
    let (held, _) = held.await?;
    // A listing of the run is not the account's.
    let held: Arc<Vec<Clamp>> = Arc::new(held.ok_or(Stop::Ends)?);
    for at in 0..held.len() {
        if at > 0 && began.elapsed() >= UNTIL {
            break;
        }
        let held = Arc::clone(&held);
        let settled = marketplace(of.marketplace, &job, async move |handler, job| {
            put_back(handler, &job.context, &job.run(), &held[at]).await
        });
        match settled.await {
            Ok(((), events)) => of.commits.record_ids(MARKETPLACE, events),
            Err(Stop::Ends) => return Err(Stop::Ends),
            Err(_) => {}
        }
    }
    let left = marketplace(of.marketplace, &job, async |handler, job| {
        held_by(handler, &job.run()).await
    });
    let (left, _) = left.await?;
    let state = if left == 0 { "released" } else { "engaged" };
    let numbers = [ended.revision, job.listings.len() as i64, held.len() as i64];
    let [revision, requested, examined] = numbers.map(|number| number.to_string());
    let said = [
        of.run,
        of.which.id,
        of.which.account,
        state,
        &revision,
        &requested,
        &examined,
    ];
    let mut session = of.db.session().await?;
    session
        .execute(STATUS, &Said::all(&said.map(Said::from)))
        .await?;
    Ok(())
}

/// One transaction on Marketplace, done once more when others had reserved what it changes. With it come the events
/// it stored.
pub async fn marketplace<T, F>(
    pool: &Pool,
    job: &Arc<Job>,
    work: F,
) -> Result<(T, Vec<(String, i64)>), Stop>
where
    T: Send + 'static,
    F: AsyncFnOnce(&mut Handler<'_>, &Job) -> Result<T, Error> + Clone + Send + 'static,
{
    let wakes = pool.wakes().is_some();
    let mut writes = OwnerWrite::new(pool, Some(pool));
    loop {
        let (job, work) = (Arc::clone(job), work.clone());
        let lent = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, MARKETPLACE, wakes);
            match work(&mut handler, &job).await {
                Ok(done) => Ok((done, handler.told())),
                Err(Error::Unsettled) => Err(Stop::Unsettled(handler.take_unsettled())),
                Err(error) => Err(error.into()),
            }
        };
        let (mut write, done) = writes.begin().await?.lend(lent).await?;
        if let Err(Stop::Unsettled(keys)) = &done {
            write.meets(keys);
        }
        if let Finished::Done(done) = writes.finish(write, done).await? {
            return Ok(done);
        }
    }
}
