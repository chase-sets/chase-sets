//! One pass of `channels-ebay-orders`. Its three parts run side by side, so a slow one
//! never delays the others: they take turns with the database and wait for eBay at the
//! same time.
use crate::shipping::Status;
use chase_sets_channels_ebay::{
    Custody, Ebay,
    postgres::{CHANNELS, grant},
};
use chase_sets_inventory_channel_sale_recorder::{
    Cancellation, Command,
    postgres::{self as inventory, Outcome, Stop},
};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::Context,
    job::Schedule,
    steps::{Completion, Fault, Steps, Tally, run_steps_fenced},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chrono::{DateTime, Utc};
pub use reads::SOON;
use std::{
    cell::{Cell, RefCell},
    num::NonZeroU32,
    time::Duration,
};
use tokio::{
    sync::Mutex,
    time::{Instant, timeout_at},
};
use tokio_postgres::{Row, types::FromSql};
use zeroize::Zeroizing;

pub(crate) mod added;
pub(crate) mod lanes;
pub(crate) mod open;
pub(crate) mod reads;
pub(crate) mod shipments;

/// How far into a pass each kind of work may still begin. What eBay is asked ends by
/// `ASKED`, so there is time left to record what it said. A sale begun just before
/// `RECORDED` still has time where two of its statements wait their longest.
pub(crate) const CLAIMED: Duration = Duration::from_secs(25);
pub(crate) const OPENED: Duration = Duration::from_secs(35);
pub(crate) const ASKED: Duration = Duration::from_secs(45);
pub(crate) const RECORDED: Duration = Duration::from_secs(50);
/// Who the worker's events are by.
pub(crate) const USER: &str = "usr_channels_worker";
/// The databases a pass opens beside Channels' own: Inventory's, and
/// Marketplace's for the outcome of a repricing request that reserved the stock.
pub const FURTHER: &[&str] = &["inventory", "marketplace"];

/// Public so the host's registry reads its schedule.
pub struct Orders;

impl Orders {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels-ebay-orders",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of `channels-ebay-orders`. The host names the eBay application and
/// keyring (`chase_sets_channels_ebay::keep`) before the first, and the databases of
/// `inventory` and `marketplace`. Without an application there is nothing to do, as in the
/// incumbent.
///
/// Of the pass it returns, `due` counts the sellers' orders, shipments and listings it
/// took up, `ran` those that did not fail and `acted` those that came to something.
pub async fn run_orders(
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
        let pass = Pass {
            custody,
            ebay,
            started: Instant::now(),
            steps: Mutex::new(&mut *steps),
            ended: Cell::new(None),
            settled: RefCell::default(),
        };
        tokio::join!(shipments::run(&pass), lanes::run(&pass), reads::run(&pass));
        let done = pass.done()?;
        if !done.failed.is_empty() {
            // The incumbent goes on after a failure too, and throws the first at the end.
            steps.complete_as(Completion::Skip);
        }
        Ok(done)
    };
    run_steps_fenced(&Orders::SCHEDULE, interval_ms, target, control, owner, work).await
}

/// What the parts of a pass share.
pub(crate) struct Pass<'a, 'b> {
    custody: &'a Custody,
    pub ebay: &'a Ebay,
    started: Instant,
    steps: Mutex<&'a mut Steps<'b>>,
    /// Why nothing more may be done in this pass.
    ended: Cell<Option<Error>>,
    /// What came of each item taken up.
    settled: RefCell<Vec<(String, Result<bool, Stop>)>>,
}

impl Pass<'_, '_> {
    /// Whether it has run for less than `limit`.
    fn within(&self, limit: Duration) -> bool {
        self.started.elapsed() < limit
    }

    fn ended(&self) -> bool {
        self.ended.get().is_some()
    }

    /// One transaction in Channels, which writes nothing where `work` refuses.
    async fn on<T>(
        &self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop>,
    ) -> Result<T, Stop> {
        self.transaction(true, work).await
    }

    /// `on` for what eBay was told already, which is recorded even where the lease was lost
    /// meanwhile. Its statements must hold their own against another worker's.
    async fn settle<T>(
        &self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop>,
    ) -> Result<T, Stop> {
        self.transaction(false, work).await
    }

    async fn transaction<T>(
        &self,
        leased: bool,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Stop>,
    ) -> Result<T, Stop> {
        let mut steps = self.steps.lock().await;
        let ended = self.ended.get();
        if let Some(error) = ended.filter(|error| leased || *error == Error::Drain) {
            return Err(error.into());
        }
        let mut refused = None;
        let work = async |handler: &mut Handler<'_>| {
            work(handler).await.map_err(|stop| match stop {
                Stop::Failed(error) => error,
                Stop::Refused(code) => {
                    refused = Some(code);
                    Error::Handler
                }
            })
        };
        let done = if leased {
            steps.on(CHANNELS, work).await
        } else {
            steps.settle(CHANNELS, work).await
        };
        done.map_err(|error| match refused {
            Some(code) if error == Error::Handler => Stop::Refused(code),
            _ => self.end(error),
        })
    }

    /// Keeps an error that ends the pass for all of its parts.
    fn end(&self, error: Error) -> Stop {
        if error == Error::Drain || (error == Error::Lease && !self.ended()) {
            self.ended.set(Some(error));
        }
        error.into()
    }

    /// Has Inventory record a sale, in its own database.
    async fn record(&self, command: &Command) -> Result<Outcome, Stop> {
        self.told(async |steps: &mut Steps<'_>| inventory::record(steps, command).await)
            .await
    }

    /// Tells Inventory that eBay cancelled a sale.
    async fn cancel(&self, cancellation: &Cancellation) -> Result<(), Stop> {
        self.told(async |steps: &mut Steps<'_>| inventory::cancel(steps, cancellation).await)
            .await
    }

    async fn told<T>(
        &self,
        work: impl AsyncFnOnce(&mut Steps<'_>) -> Result<T, Stop>,
    ) -> Result<T, Stop> {
        let mut steps = self.steps.lock().await;
        if let Some(error) = self.ended.get() {
            return Err(error.into());
        }
        work(&mut steps).await.map_err(|stop| match stop {
            Stop::Failed(error) => self.end(error),
            refused => refused,
        })
    }

    /// What eBay is asked with for a seller. None while their grant is no good, or cannot
    /// be opened here.
    async fn token(
        &self,
        account: &str,
        connection: &str,
    ) -> Result<Option<Zeroizing<String>>, Stop> {
        self.on(async |handler: &mut Handler<'_>| {
            let grant = grant(handler, self.custody, account, connection).await?;
            Ok(grant.map(|grant| grant.access_token))
        })
        .await
    }

    /// What eBay answers by `until`, and early enough to record it. No transaction is open
    /// meanwhile.
    async fn asked<T>(&self, until: Option<Instant>, answer: impl Future<Output = T>) -> Option<T> {
        let last = self.started + ASKED;
        let until = until.map_or(last, |until| until.min(last));
        if Instant::now() >= until {
            return None;
        }
        timeout_at(until, answer).await.ok()
    }

    /// Keeps what came of an item, and each of its failures once.
    fn note(&self, item: &str, came: Result<bool, Stop>) {
        let mut settled = self.settled.borrow_mut();
        let known = |(known, before): &(String, _)| known == item && *before == came;
        if came.is_ok() || !settled.iter().any(known) {
            settled.push((item.to_owned(), came));
        }
    }

    /// Every item had its turn. One that failed is reported and does not undo the rest.
    fn done(self) -> Result<Done, Error> {
        if let Some(error) = self.ended.get() {
            return Err(error);
        }
        let settled = self.settled.into_inner();
        let mut tally = Tally::of(settled.len());
        for (item, came) in settled {
            let came = came.map_err(|stop| match stop {
                Stop::Refused(code) => Fault::Failed(code.to_owned()),
                Stop::Failed(error) => error.into(),
            });
            tally.count(&item, came)?;
        }
        Ok(tally.into())
    }
}

/// `accountScopedWorkerContext`
fn context(tenant: &str, account: &str) -> Context {
    Context {
        audit: Audit {
            tenant_id: tenant.into(),
            performed_by_user_id: USER.into(),
            for_account_id: account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

fn column<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

/// A time as a `Date` holds it: whole milliseconds.
fn time(row: &Row, at: usize) -> Result<i64, Error> {
    column(row, at).map(|at: DateTime<Utc>| at.timestamp_millis())
}

fn maybe_time(row: &Row, at: usize) -> Result<Option<i64>, Error> {
    column(row, at).map(|at: Option<DateTime<Utc>>| at.map(|at| at.timestamp_millis()))
}

fn date(ms: i64) -> Result<DateTime<Utc>, Error> {
    DateTime::from_timestamp_millis(ms).ok_or(Error::State)
}

/// This process's clock, in milliseconds.
fn clock() -> Result<i64, Error> {
    Ok(Utc::now().timestamp_millis())
}

fn status(text: &str) -> Result<Status, Error> {
    Status::named(text).ok_or(Error::State)
}
