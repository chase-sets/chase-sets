//! One pass of `channels.ebay-card-origins` (`processCardOrigins`).
use chase_sets_channels_ebay::{
    card_origins::{ADDED, CLOSED, FINISHED, HOLD, SALES, SHOWN, SLOWEST, UNNAMED},
    postgres::CHANNELS,
};
use chase_sets_marketplace_inbound_clamp_releaser::{
    Run,
    postgres::{engage, recover},
};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::Context,
    job::Schedule,
    steps::{Fault, Steps, Tally, run_steps_fenced},
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use std::{
    num::NonZeroU32,
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

pub(crate) mod look;

/// Whose listings a pass takes off sale and puts back.
pub const FURTHER: &[&str] = &["marketplace"];
/// `sweepMs`
pub(crate) const SWEEP: Duration = Duration::from_secs(600);
/// `holdsPerPass`
pub(crate) const HOLDS: usize = 50;
/// No card is taken up later in a pass than this.
pub(crate) const STARTING: Duration = Duration::from_secs(10);
/// A card that was taken up goes on with its next listing until this, so the pass ends by itself.
pub(crate) const WORKING: Duration = Duration::from_secs(20);

/// Public so the host's registry reads its schedule.
pub struct CardOrigins;

impl CardOrigins {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels.ebay-card-origins",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // eBay's listings are read until 60 seconds. The host cuts a pass off at 75.
        pass_timeout: Duration::from_secs(70),
    };
}

/// One leased pass of `channels.ebay-card-origins`. The host names the eBay application
/// (`chase_sets_channels_ebay::keep`) before the first. Without one there is nothing to do.
///
/// Of the pass it returns, `due` counts the cards it took up and the seller it looked for, `ran`
/// those that no failure stopped and `acted` those that are done: a card whose listings are as they
/// should be now, and a look that read every listing.
pub async fn run_card_origins(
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
        sweep(steps).await?;
        let mut tally = settle_cards(steps).await?;
        // It comes last, so no pause that is due waits for eBay.
        look::work(custody, ebay, steps, &mut tally).await?;
        Ok(tally.into())
    };
    let schedule = &CardOrigins::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

/// What this process need not do again for ten minutes.
pub(crate) struct Rest(Mutex<Option<Instant>>);

impl Rest {
    pub const fn new() -> Self {
        Self(Mutex::new(None))
    }

    fn since(&self) -> MutexGuard<'_, Option<Instant>> {
        self.0.lock().unwrap_or_else(|broken| broken.into_inner())
    }

    pub fn begin(&self) {
        *self.since() = Some(Instant::now());
    }

    pub fn lasts(&self) -> bool {
        self.since().is_some_and(|at| at.elapsed() < SWEEP)
    }
}

/// Forgets what need not be kept, notes the cards that were added before this was kept, and has
/// orders read for their sellers. The first pass of this process does it.
async fn sweep(steps: &mut Steps<'_>) -> Result<(), Error> {
    static DONE: Rest = Rest::new();
    if DONE.lasts() {
        return Ok(());
    }
    for (sql, values) in [
        (CLOSED, [].as_slice()),
        (UNNAMED, &[]),
        (ADDED, &[&None::<&str> as &(dyn ToSql + Sync)]),
        (SALES, &[]),
    ] {
        steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                handler.run(sql, values).await
            })
            .await?;
    }
    DONE.begin();
    Ok(())
}

/// A card whose listings are to go off sale, or back (`OriginHold`).
#[derive(Debug)]
struct Hold {
    account: String,
    item: String,
    binding: String,
    /// The pauses to let go, or those made so far with the one to make now last.
    ids: Vec<String>,
    settled: bool,
    listings: Vec<String>,
}

async fn settle_cards(steps: &mut Steps<'_>) -> Result<Tally, Error> {
    let mut tally = Tally::of(0);
    for _ in 0..HOLDS {
        if steps.elapsed() >= STARTING {
            break;
        }
        // It is due again later from here on, whatever comes of it.
        let Some(hold) = steps.on(CHANNELS, claim).await? else {
            break;
        };
        tally.found(1);
        let settled = settle(steps, &hold).await;
        tally.count(&hold.item, settled)?;
    }
    Ok(tally)
}

pub(crate) fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

async fn claim(handler: &mut Handler<'_>) -> Result<Option<Hold>, Error> {
    let rows = handler.rows(HOLD, &[&SLOWEST, &SHOWN]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Hold {
        account: get(row, "accountId")?,
        item: get(row, "itemId")?,
        binding: get(row, "bindingId")?,
        ids: get(row, "holdIds")?,
        settled: get(row, "settled")?,
        listings: get(row, "listingIds")?,
    }))
}

/// Whether the card's listings are as they should be. The pause is Marketplace's own, which
/// remembers what it paused and leaves every other pause alone.
async fn settle(steps: &mut Steps<'_>, hold: &Hold) -> Result<bool, Fault> {
    // While these facts are being rebuilt they may not show the listings that were paused.
    if hold.listings.is_empty() {
        return Ok(false);
    }
    let context = acting(&hold.account);
    let names: Vec<String> = hold
        .ids
        .iter()
        .map(|id| format!("ebay-card-{id}"))
        .collect();
    let run = |id| Run {
        account: &hold.account,
        connection: &hold.binding,
        id,
    };
    let is_done = if hold.settled {
        let (mut held, mut failed) = (0, None);
        for (n, name) in names.iter().enumerate() {
            // It goes on with the same pauses when it is due again.
            if n > 0 && steps.elapsed() >= WORKING {
                return Ok(false);
            }
            let recovered = recover(steps, &context, &run(name), &hold.listings, WORKING).await?;
            held += recovered.held;
            failed = failed.or(recovered.failed);
        }
        if let Some(code) = failed.filter(|_| held > 0) {
            return Err(Fault::Failed(code));
        }
        held == 0
    } else {
        let name = names.last().ok_or(Error::State)?;
        engage(steps, &context, &run(name), &hold.listings, WORKING).await?
    };
    if is_done {
        let Hold { account, item, .. } = hold;
        steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let values: [&(dyn ToSql + Sync); 4] = [account, item, &hold.ids, &hold.settled];
                handler.run(FINISHED, &values).await
            })
            .await?;
    }
    Ok(is_done)
}

/// `accountScopedWorkerContext`.
fn acting(account: &str) -> Context {
    Context {
        audit: Audit {
            tenant_id: "tnt_channels_worker".into(),
            performed_by_user_id: "usr_channels_worker".into(),
            for_account_id: account.into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}
