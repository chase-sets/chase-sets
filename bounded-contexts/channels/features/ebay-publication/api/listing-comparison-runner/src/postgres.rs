//! One pass of `channels.ebay-listing-comparison`: the listings of one seller that are due
//! (`compareListings`).
use crate::compare::{Now, Verdict, compare};
use chase_sets_channels_desired_state_runner::postgres::publishable;
use chase_sets_channels_ebay::{
    Call,
    postgres::{CHANNELS, grant},
};
use chase_sets_channels_ebay_listing_check_runner::postgres::{Pass, Stop};
use chase_sets_channels_outbound_operations_runner::offer::{self, Refusal};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Steps, run_steps_fenced},
};
use futures_util::future::join_all;
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    num::NonZeroU32,
    time::Duration,
};
use store::{AGAIN, Due, Key, LIMITED, Look};
use tokio::time::Instant;
use zeroize::Zeroizing;

mod ends;
pub(crate) mod store;

/// How many listings are read side by side.
pub(crate) const PARALLEL: usize = 5;
/// No listing is begun once the pass is this old. eBay has 15 seconds for each, and what was
/// found has to be kept after that.
pub(crate) const BEGIN: Duration = Duration::from_secs(30);

/// Public so the host's registry reads its schedule.
pub struct ListingComparison;

impl ListingComparison {
    pub const SCHEDULE: Schedule = Schedule {
        name: "channels.ebay-listing-comparison",
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of `channels.ebay-listing-comparison`. The host names the eBay application
/// and keyring (`chase_sets_channels_ebay::keep`) before the first.
///
/// Of the pass it returns, `due` counts the listings it looked at, `ran` those that no failure
/// of ours stopped and `acted` those eBay answered for. A seller's recorded ends count as one
/// more.
pub async fn run_listing_comparison(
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
        compare_listings(&pass).await?;
        let done = pass.done()?;
        if !done.failed.is_empty() {
            steps.complete_as(Completion::Skip);
        }
        Ok(done)
    };
    let schedule = &ListingComparison::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

/// A listing eBay no longer has under its number, once two looks agree.
pub(crate) struct Gone {
    pub look: Look,
    /// Whether it is up again under another.
    pub relisted: bool,
}

/// Why a listing was not looked at to the end.
enum Halt {
    Ebay(Refusal),
    Failed(Error),
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// One transaction whose work refuses nothing.
async fn on<T>(
    pass: &Pass<'_, '_>,
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
) -> Result<T, Error> {
    let done = pass.on(async |handler: &mut Handler<'_>| Ok(work(handler).await?));
    done.await.map_err(|stop| match stop {
        Stop::Failed(error) => error,
        Stop::Refused(_) => Error::State,
    })
}

async fn compare_listings(pass: &Pass<'_, '_>) -> Result<(), Error> {
    let environment = pass.ebay.environment().as_str();
    on(pass, async |handler| store::follow(handler).await).await?;
    let claimed = on(pass, async |handler| {
        store::claim(handler, environment).await
    });
    let Some(due) = claimed.await? else {
        return Ok(());
    };
    let Due {
        account,
        connection,
        keys,
    } = &due;
    let granted = on(pass, async |handler| {
        grant(handler, pass.custody, account, connection).await
    });
    let Some(granted) = granted.await? else {
        return pause(pass, connection, keys).await;
    };
    let round = Round {
        pass,
        token: granted.access_token,
        waiting: RefCell::new(keys.iter().cloned().collect()),
        limited: Cell::new(false),
        gone: RefCell::default(),
    };
    join_all((0..PARALLEL).map(|_| round.turns())).await;
    let left: Vec<Key> = round.waiting.into_inner().into();
    let gone = round.gone.into_inner();
    if !gone.is_empty() {
        let came = ends::record(pass, account, connection, &gone).await;
        pass.note(format!("ended eBay listings of {connection}"), came);
    }
    if pass.over() || left.is_empty() {
        return Ok(());
    }
    if round.limited.get() {
        return pause(pass, connection, &left).await;
    }
    // Nobody has looked at these yet, so the next pass does.
    on(pass, async |handler| {
        store::look_again(handler, &left, 0.0).await
    })
    .await
}

/// Leaves the seller alone for a while. What this pass could not look at gets its turn sooner
/// than a listing that was looked at.
async fn pause(pass: &Pass<'_, '_>, connection: &str, left: &[Key]) -> Result<(), Error> {
    on(pass, async |handler| {
        store::pause(handler, connection).await?;
        store::look_again(handler, left, LIMITED).await
    })
    .await
}

struct Round<'a, 'b, 'c> {
    pass: &'a Pass<'b, 'c>,
    token: Zeroizing<String>,
    waiting: RefCell<VecDeque<Key>>,
    /// eBay asked for fewer calls.
    limited: Cell<bool>,
    gone: RefCell<Vec<Gone>>,
}

impl Round<'_, '_, '_> {
    /// Looks at one listing after another while there is time and eBay takes calls.
    async fn turns(&self) {
        while !self.limited.get() && !self.pass.over() && Instant::now() < self.pass.at(BEGIN) {
            let next = self.waiting.borrow_mut().pop_front();
            let Some(key) = next else {
                return;
            };
            let came = match self.look(&key).await {
                Err(Halt::Ebay(Refusal::RateLimited)) => {
                    self.limited.set(true);
                    self.waiting.borrow_mut().push_front(key);
                    return;
                }
                Err(Halt::Ebay(Refusal::Unavailable)) => on(self.pass, async |handler| {
                    store::look_again(handler, [&key], LIMITED).await
                })
                .await
                .map(|()| false),
                Err(Halt::Ebay(_)) => Ok(false),
                Err(Halt::Failed(error)) => Err(error),
                Ok(answered) => Ok(answered),
            };
            self.pass.note(
                format!("eBay listing {} of {}", key.external, key.connection),
                came,
            );
        }
    }

    /// One look. False where eBay was not asked, or there was nothing to compare with.
    async fn look(&self, key: &Key) -> Result<bool, Halt> {
        let (pass, looked) = (self.pass, async |handler: &mut Handler<'_>| {
            let look = store::look(handler, key).await?;
            if look.as_ref().is_some_and(|look| look.busy) {
                store::look_again(handler, [key], AGAIN).await?;
                return Ok(None);
            }
            Ok(look)
        });
        let Some(look) = on(pass, looked).await? else {
            return Ok(false);
        };
        let asked = pass
            .ebay
            .send(Call::Get, &offer::path(&look.offer), &self.token)
            .await;
        let now = Now::read(&offer::said(asked).map_err(Halt::Ebay)?);
        let found = on(pass, async |handler| judge(handler, &look, &now).await).await?;
        let Some((verdict, confirmed)) = found else {
            return Ok(false);
        };
        let relisted = matches!(verdict, Verdict::Relisted(_));
        if confirmed && (relisted || matches!(verdict, Verdict::Ended(_))) {
            self.gone.borrow_mut().push(Gone { look, relisted });
        }
        Ok(true)
    }
}

/// Compares what eBay said with what is here now, and keeps what came of it. None where the
/// listing is not managed any more.
async fn judge(
    handler: &mut Handler<'_>,
    look: &Look,
    now: &Now,
) -> Result<Option<(Verdict, bool)>, Error> {
    let compared = look.compared()?;
    let Some(sales) = store::sales(handler, &look.key, now.offer.sold).await? else {
        return Ok(None);
    };
    let stock = if store::known(handler, &look.listing).await? {
        publishable(handler, &look.key.connection, &look.listing).await?
    } else {
        None
    };
    let verdict = compare(&compared, now, sales, stock);
    let wanted = compared.wanted.as_ref();
    let hash = wanted.map(|wanted| wanted.hash.as_str());
    let confirmed = store::keep(handler, &look.key, &verdict, hash).await?;
    Ok(Some((verdict, confirmed)))
}
