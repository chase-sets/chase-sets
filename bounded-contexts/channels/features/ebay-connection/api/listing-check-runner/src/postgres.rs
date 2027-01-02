//! One pass of `channels.ebay-listing-checks`: the check that is due, or else what one
//! seller still wants listed on eBay.
use crate::Refusal;
use chase_sets_channels_ebay::{Custody, Ebay, postgres::CHANNELS};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::Context,
    job::Schedule,
    steps::{Completion, Steps, Tally, run_steps_fenced},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::{
    cell::{Cell, RefCell},
    future::poll_fn,
    num::NonZeroU32,
    pin::pin,
    task::Poll,
    time::Duration,
};
use tokio::{
    sync::Mutex,
    time::{Instant, sleep_until},
};
use tokio_postgres::{Row, types::FromSql};

pub mod asking;
pub mod budget;
pub(crate) mod check;
pub mod judging;
pub(crate) mod listings;
pub mod origins;
pub mod sales;
pub mod state;
pub mod stock;

/// The database a pass reads beside Channels' own, for the hold of a seller who is
/// switching over.
pub const FURTHER: &[&str] = &["inventory"];

/// Public so the host's registry reads its schedule.
pub struct ListingChecks;

impl ListingChecks {
    pub const SCHEDULE: Schedule = Schedule {
        name: "job:channels.ebay-listing-checks.lane-1",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // What eBay is asked ends sooner. The host cuts a pass off at 75 seconds.
        pass_timeout: Duration::from_secs(70),
    };
}

/// One leased pass of `channels.ebay-listing-checks`. The host names the eBay application
/// and keyring (`chase_sets_channels_ebay::keep`) before the first, and the database of
/// `inventory`. Without an application eBay cannot be asked, so checks wait for a worker
/// that has one. The incumbent tries each of them three times and calls it failed.
///
/// Of the pass it returns, `due` counts the check or the new listings it took up, `ran`
/// those that no database failure stopped and `acted` those that came to something.
pub async fn run_listing_checks(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let Some(ebay) = &custody.ebay else {
        return Ok(JobPass::NotDue.into());
    };
    let work = async |steps: &mut Steps<'_>| {
        let pass = Pass::new(custody, ebay, steps);
        // A check first: new listings are only sent when what eBay has is known.
        if !check::run(&pass).await? {
            listings::run(&pass).await?;
        }
        let done = pass.done()?;
        if !done.failed.is_empty() {
            steps.complete_as(Completion::Skip);
        }
        Ok(done)
    };
    let schedule = &ListingChecks::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

/// Why something was not done.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// For a reason the seller may be told.
    Refused(Refusal),
    Failed(Error),
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

/// What the parts of a pass share, here and in the other job that reads what a seller has
/// on eBay.
pub struct Pass<'a, 'b> {
    pub custody: &'a Custody,
    pub ebay: &'a Ebay,
    began: Instant,
    steps: Mutex<&'a mut Steps<'b>>,
    /// Why nothing more may be begun in this pass.
    ended: Cell<Option<Error>>,
    /// What came of each item taken up.
    settled: RefCell<Vec<(String, Result<bool, Error>)>>,
}

impl<'a, 'b> Pass<'a, 'b> {
    /// One that begins now.
    pub fn new(custody: &'a Custody, ebay: &'a Ebay, steps: &'a mut Steps<'b>) -> Self {
        Self {
            custody,
            ebay,
            began: Instant::now(),
            steps: Mutex::new(steps),
            ended: Cell::new(None),
            settled: RefCell::default(),
        }
    }

    /// The moment the pass is this old.
    pub fn at(&self, age: Duration) -> Instant {
        self.began + age
    }

    /// Whether nothing more may be begun.
    pub fn over(&self) -> bool {
        self.ended.get().is_some()
    }

    /// One transaction in Channels, which writes nothing where `work` refuses.
    pub async fn on<T>(
        &self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop>,
    ) -> Result<T, Stop> {
        let mut steps = self.steps.lock().await;
        if let Some(error) = self.ended.get() {
            return Err(error.into());
        }
        let mut refused = None;
        let done = steps.on(CHANNELS, refusing(work, &mut refused)).await;
        self.told(done, refused)
    }

    /// `on` for what eBay was told already, or for giving back what was claimed: done even
    /// where the lease was lost meanwhile, or the end of a transaction before it is not
    /// known. Its statements must hold their own against another worker's, and against
    /// that transaction.
    pub async fn settle<T>(
        &self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop>,
    ) -> Result<T, Stop> {
        let mut steps = self.steps.lock().await;
        if self.ended.get() == Some(Error::Drain) {
            steps.reopen().await?;
        }
        let mut refused = None;
        let done = steps.settle(CHANNELS, refusing(work, &mut refused)).await;
        self.told(done, refused)
    }

    /// Work of its own that needs more than one transaction, or one in another context. What
    /// comes of it there ends the pass as it does in Channels.
    pub async fn beyond<T>(
        &self,
        work: impl AsyncFnOnce(&mut Steps<'b>) -> Result<T, Error>,
    ) -> Result<T, Stop> {
        let mut steps = self.steps.lock().await;
        if let Some(error) = self.ended.get() {
            return Err(error.into());
        }
        let done = work(&mut steps).await;
        self.told(done, None)
    }

    fn told<T>(&self, done: Result<T, Error>, refused: Option<Refusal>) -> Result<T, Stop> {
        done.map_err(|error| match refused {
            Some(refusal) if error == Error::Handler => refusal.into(),
            _ => {
                let kept = self.ended.get();
                if error == Error::Drain || (error == Error::Lease && kept.is_none()) {
                    self.ended.set(Some(error));
                }
                error.into()
            }
        })
    }

    /// Keeps what came of an item. An error is one of ours, never the seller's or eBay's.
    pub fn note(&self, item: String, came: Result<bool, Error>) {
        self.settled.borrow_mut().push((item, came));
    }

    /// What came of the pass, or why it must end.
    pub fn done(self) -> Result<Done, Error> {
        if let Some(error) = self.ended.get() {
            return Err(error);
        }
        let settled = self.settled.into_inner();
        let mut tally = Tally::of(settled.len());
        for (item, came) in settled {
            tally.count(&item, came.map_err(Into::into))?;
        }
        Ok(tally.into())
    }
}

/// What `reading` comes to by `until`. It is not left while it has a transaction open.
pub async fn by<T>(
    until: Instant,
    open: &Cell<bool>,
    reading: impl Future<Output = T>,
) -> Option<T> {
    let mut reading = pin!(reading);
    let mut end = pin!(sleep_until(until));
    poll_fn(|cx| {
        if let Poll::Ready(read) = reading.as_mut().poll(cx) {
            return Poll::Ready(Some(read));
        }
        if end.as_mut().poll(cx).is_ready() && !open.get() {
            return Poll::Ready(None);
        }
        Poll::Pending
    })
    .await
}

/// `work` with its refusal kept aside, so that its transaction rolls back.
fn refusing<T>(
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop>,
    refused: &mut Option<Refusal>,
) -> impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error> {
    async |handler: &mut Handler<'_>| {
        work(handler).await.map_err(|stop| match stop {
            Stop::Failed(error) => error,
            Stop::Refused(refusal) => {
                *refused = Some(refusal);
                Error::Handler
            }
        })
    }
}

/// The context a request was stored with: `{tenantId, audit}`.
pub(crate) fn context(stored: &Value) -> Option<Context> {
    let text = |value: &Value, name: &str| value.get(name)?.as_str().map(str::to_owned);
    let audit = stored.get("audit")?;
    Some(Context {
        audit: Audit {
            tenant_id: text(stored, "tenantId")?,
            performed_by_user_id: text(audit, "performedByUserId")?,
            for_account_id: text(audit, "forAccountId")?,
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    })
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

/// A time as a `Date` holds it: whole milliseconds.
fn whole_ms(at: DateTime<Utc>) -> Result<DateTime<Utc>, Error> {
    DateTime::from_timestamp_millis(at.timestamp_millis()).ok_or(Error::State)
}

/// This process's clock, as `new Date()` reads it.
fn now() -> Result<DateTime<Utc>, Error> {
    whole_ms(Utc::now())
}
