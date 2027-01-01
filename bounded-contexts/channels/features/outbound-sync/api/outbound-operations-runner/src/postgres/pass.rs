//! One pass of the lane, on its lease: what is cleared up, the Live exports that are
//! due, and then the operations it claims, each attempted at eBay and settled in a
//! transaction of its own. The attempts of a claim run side by side: they take turns
//! with the database and wait for eBay at the same time.
use super::claims::claim_batch;
use super::held::Cutover;
use super::settles::{Said, Spent, recover_expired, settle_attempt};
use super::writers::{ConnectionHealth, LinkOutcomes};
use super::{CHANNELS, Operation, bound, exports, publication, recovery, time};
use crate::attempt::{self, Left, Managed, Shop, Stop};
use crate::budget::{self, POLICY_KEY, Policy};
use crate::claim::Claimed;
use crate::live_export::Scan;
use crate::offer::{self, CHANGE, Change, Offer, Price, Refusal};
use crate::refusal::{self, Asking, Called};
use crate::settle::Answer;
use crate::stock::to_show;
use crate::{LANES, claim_owner, safe_integer};
use chase_sets_channels_desired_state_runner::postgres::publishable;
use chase_sets_channels_ebay::{Call, Custody, Ebay, postgres::grant};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    notes,
    postgres::{
        Handler,
        job::Schedule,
        steps::{Completion, Fault, Steps, run_steps_fenced},
        sweeps::Failed,
    },
};
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::{cell::Cell, num::NonZeroU32, time::Duration};
use tokio::{
    sync::Mutex,
    time::{Instant, timeout_at},
};
use zeroize::Zeroizing;

/// How far into a pass lapsed attempts may still be ended one by one, exports asked for,
/// and operations claimed. What eBay is asked ends by `ASKED`, so there is time left to
/// record what it said.
pub(crate) const RECOVERED: Duration = Duration::from_secs(10);
pub(crate) const SCHEDULED: Duration = Duration::from_secs(15);
pub(crate) const CLAIMED: Duration = Duration::from_secs(20);
pub(crate) const ASKED: Duration = Duration::from_secs(40);
/// The database a pass reads beside Channels' own, for the hold of a seller who is
/// switching over.
pub const FURTHER: &[&str] = &["inventory"];
/// What a pass that could not ask for the exports names, and one that could not clear up.
const EXPORTS: &str = "live-exports";
const RECOVERY: &str = "recovery";
/// How many lapsed attempts a pass takes up.
const LAPSED: usize = 64;

/// Where the next pass goes on asking for exports.
static SCAN: Scan = Scan::new();

/// Public so the host's registry reads its schedule.
pub struct OutboundOperations;

impl OutboundOperations {
    pub const SCHEDULE: Schedule = Schedule {
        name: LANES[0],
        target: CHANNELS,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass of the first lane. The host names the eBay application and keyring
/// (`chase_sets_channels_ebay::keep`) before the first, and Inventory's database. Without
/// an application the lane still runs, and ends eBay's operations as the incumbent does.
///
/// Of the pass it returns, `due` counts the claims it cleared up, the exports it asked for
/// and the operations it took up, and `ran` those that did not fail.
pub async fn run_outbound_operations(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let custody = chase_sets_channels_ebay::kept().ok_or(Error::Session)?;
    let claimant = claim_owner(owner, LANES[0]).ok_or(Error::Identity)?;
    let work = async |steps: &mut Steps<'_>| {
        let mut done = Counted::default();
        if let Err(error) = recover(steps, &mut done).await {
            done.fail(RECOVERY, error)?;
        }
        schedule(steps, &mut done).await?;
        publish(steps, custody, &claimant, &mut done).await?;
        if !done.failed.is_empty() {
            // The incumbent goes on after a failure too, and throws at the end.
            steps.complete_as(Completion::Skip);
        }
        Ok(done.done())
    };
    let schedule = &OutboundOperations::SCHEDULE;
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}

#[derive(Default)]
struct Counted {
    ran: u64,
    failed: Vec<Failed>,
}

impl Counted {
    fn count(&mut self, items: u64) {
        self.ran += items;
    }

    /// Names what failed without ending the pass.
    fn fail(&mut self, item: &str, error: Error) -> Result<(), Error> {
        match Fault::from(error) {
            Fault::Ends(error) => Err(error),
            Fault::Failed(code) => {
                self.failed.push(Failed {
                    item: item.to_owned(),
                    code: Some(code),
                });
                Ok(())
            }
        }
    }

    fn done(self) -> Done {
        let ran = self.ran;
        let due = ran + self.failed.len() as u64;
        Done {
            failed: self.failed,
            ..JobPass::Ran {
                due,
                ran,
                acted: ran,
            }
            .into()
        }
    }
}

/// `recoverExpiredClaimedOperations`, each part in a transaction of its own. One that
/// fails leaves those after it to the next pass, but an attempt fails alone.
async fn recover(steps: &mut Steps<'_>, done: &mut Counted) -> Result<(), Error> {
    let at = time::now()?;
    let at = at.as_str();
    let pulls = steps.on(CHANNELS, async |handler| {
        recovery::order_pulls(handler, at).await
    });
    done.count(pulls.await?);
    let exports = steps.on(CHANNELS, async |handler| {
        recovery::live_exports(handler, at).await
    });
    done.count(exports.await?);
    let write_backs = steps.on(CHANNELS, async |handler| {
        recovery::write_backs(handler, at).await
    });
    done.count(write_backs.await?);
    let disconnected = steps.on(CHANNELS, async |handler| {
        recovery::disconnected(handler, at).await
    });
    done.count(disconnected.await?);
    let canaries = steps.on(CHANNELS, async |handler| {
        recovery::canaries(handler, at).await
    });
    done.count(canaries.await?);
    lapsed(steps, done, at).await?;
    let reservations = steps.on(CHANNELS, async |handler| {
        bound::reservations(handler, &mut LinkOutcomes, at).await
    });
    done.count(reservations.await? as u64);
    Ok(())
}

/// `recoverExpiredInlineAttempts`
async fn lapsed(steps: &mut Steps<'_>, done: &mut Counted, at: &str) -> Result<(), Error> {
    let mut failed = Vec::new();
    for _ in 0..LAPSED {
        if steps.elapsed() >= RECOVERED {
            break;
        }
        let mut taken = None;
        let ended = steps
            .on(CHANNELS, async |handler| {
                recover_expired(handler, &mut LinkOutcomes, at, &failed, &mut taken).await
            })
            .await;
        match (ended, taken) {
            (Ok(()), Some(_)) => done.count(1),
            (Ok(()), None) => break,
            (Err(error), Some(operation)) => {
                done.fail(&operation, error)?;
                failed.push(operation);
            }
            (Err(error), None) => return Err(error),
        }
    }
    Ok(())
}

/// Asks for the Live exports that are due. A failure never holds up the listings.
async fn schedule(steps: &mut Steps<'_>, done: &mut Counted) -> Result<(), Error> {
    let health = &mut ConnectionHealth;
    match exports::schedule(steps, health, Cutover::Read, &SCAN, SCHEDULED).await {
        Ok(asked) => done.count(asked),
        Err(error) => done.fail(EXPORTS, error)?,
    }
    Ok(())
}

/// `processNextInlineOperation`
async fn publish(
    steps: &mut Steps<'_>,
    custody: &Custody,
    claimant: &str,
    done: &mut Counted,
) -> Result<(), Error> {
    if steps.elapsed() >= CLAIMED {
        return Ok(());
    }
    let started = Instant::now();
    let asked = started + ASKED.saturating_sub(steps.elapsed());
    let environment = custody
        .ebay
        .as_ref()
        .map(|ebay| ebay.environment().as_str());
    let at = time::now()?;
    let (batch, operations) = steps
        .on(CHANNELS, async |handler| {
            let policy = match handler.active_policy(POLICY_KEY, &at).await? {
                None => Policy::default(),
                Some(document) => budget::decode(&document).ok_or(Error::Handler)?,
            };
            let health = &mut ConnectionHealth;
            let cutover = Cutover::Read;
            claim_batch(
                handler,
                health,
                cutover,
                &policy,
                environment,
                claimant,
                &at,
            )
            .await
        })
        .await?;
    done.count(batch.blocked as u64);
    let pass = Attempts {
        custody,
        asked,
        steps: Mutex::new(steps),
        ended: Cell::new(None),
        unconfirmed: Cell::new(false),
    };
    let attempts = batch.claimed.iter().map(async |claimed| {
        let mut taken = operations.iter();
        let operation = taken.find(|operation| operation.operation_id == claimed.operation);
        let settled = match operation {
            Some(operation) => pass.run(operation, claimed).await,
            None => Err(Error::State),
        };
        (claimed.operation.as_str(), settled)
    });
    let settled = join_all(attempts).await;
    if let Some(error) = pass.ended.get() {
        return Err(error);
    }
    for (operation, settled) in settled {
        match settled {
            Ok(()) => done.count(1),
            Err(error) => done.fail(operation, error)?,
        }
    }
    Ok(())
}

/// What the attempts of one claim share.
struct Attempts<'p, 's> {
    custody: &'p Custody,
    /// When eBay may no longer be asked in this pass.
    asked: Instant,
    steps: Mutex<&'p mut Steps<'s>>,
    /// Why nothing more may be begun in this pass.
    ended: Cell<Option<Error>>,
    /// Whether the session's last transaction may still be open.
    unconfirmed: Cell<bool>,
}

impl Attempts<'_, '_> {
    /// Attempts one operation and settles it with what came of that, as soon as it has.
    async fn run(&self, operation: &Operation, claimed: &Claimed) -> Result<(), Error> {
        let said = self.attempt(operation, claimed).await;
        let at = time::now()?;
        let spent = Spent {
            provider: &claimed.provider,
            environment: &claimed.environment,
            budget: &claimed.budget,
        };
        let mut steps = self.steps.lock().await;
        if self.unconfirmed.get() {
            steps.reopen().await?;
            self.unconfirmed.set(false);
        }
        // eBay did it, whether or not the lease is still held. The claim it must still
        // have is this one's own.
        let settled = steps
            .settle(CHANNELS, async |handler| {
                settle_attempt(handler, &mut LinkOutcomes, operation, &spent, &said, &at).await
            })
            .await;
        settled.map_err(|error| self.end(error))
    }

    /// `invokeInlineOperation`
    async fn attempt(&self, operation: &Operation, claimed: &Claimed) -> Said {
        let began = Instant::now();
        let Some(asked) = Asked::of(&operation.operation_kind, &operation.payload) else {
            return Said::unknown();
        };
        let lease = u64::try_from(claimed.budget.max_backoff_ms).unwrap_or(0);
        let lease = began + Duration::from_millis(lease);
        match self.change(operation, &asked, lease).await {
            Ok(listing) => Said {
                answer: Answer::Succeeded,
                result: json!({
                    "kind": "succeeded",
                    "externalListingId": listing.external_listing,
                    "externalOfferId": listing.external_offer,
                }),
            },
            Err(Stop::Overran) => Said::unknown(),
            Err(Stop::Refused(refusal)) => Said {
                answer: Answer::Rejected(refusal.code().to_owned()),
                result: json!({ "kind": "rejected", "code": refusal.code() }),
            },
        }
    }

    /// `change`: finds the listing on eBay and the seller's grant, and makes it so.
    async fn change(
        &self,
        operation: &Operation,
        asked: &Asked,
        lease: Instant,
    ) -> Result<Managed, Stop> {
        let channel_listing = match asked {
            // New listings are made when the seller asks for one, and none is composed.
            Asked::Publish => return Err(Refusal::Validation.into()),
            Asked::Update { listing, .. } => listing,
            Asked::Delist => &operation.channel_listing_id,
        };
        let connection = &operation.connection_id;
        let found = self.on(async |handler| {
            let Some(listing) = publication::managed(handler, connection, channel_listing).await?
            else {
                return Ok(None);
            };
            let grant = grant(handler, self.custody, &listing.account, connection).await?;
            Ok(Some((listing, grant.map(|grant| grant.access_token))))
        });
        let (listing, token) = found.await?.ok_or(Refusal::NotFound)?;
        let (Some(ebay), Some(token)) = (&self.custody.ebay, token) else {
            return Err(Refusal::Unavailable.into());
        };
        let selling = Selling {
            pass: self,
            ebay,
            token,
            listing: &listing,
            asking: Asking {
                operation: &operation.operation_id,
                connection,
                listing: channel_listing,
            },
            lease,
        };
        match asked {
            Asked::Update {
                price, quantity, ..
            } => attempt::update(&selling, &listing, price, *quantity).await?,
            _ => attempt::delist(&selling, &listing).await?,
        }
        Ok(listing)
    }

    /// One transaction in Channels. One that fails leaves the operation to a later
    /// attempt, as any failure but a refusal of eBay's does in the incumbent.
    async fn on<T>(
        &self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Stop> {
        let mut steps = self.steps.lock().await;
        if self.ended.get().is_some() {
            return Err(Refusal::Unavailable.into());
        }
        steps.on(CHANNELS, work).await.map_err(|error| {
            self.end(error);
            Refusal::Unavailable.into()
        })
    }

    /// Keeps an error that ends the pass for all of its attempts.
    fn end(&self, error: Error) -> Error {
        if error == Error::Drain {
            self.unconfirmed.set(true);
        }
        if error == Error::Drain || (error == Error::Lease && self.ended.get().is_none()) {
            self.ended.set(Some(error));
        }
        error
    }
}

/// What an operation asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Asked {
    Publish,
    Update {
        listing: String,
        price: Price,
        quantity: i64,
    },
    Delist,
}

impl Asked {
    /// None for a payload that does not fit its operation.
    pub(crate) fn of(kind: &str, payload: &Value) -> Option<Self> {
        let drafted = payload["kind"] == "draft";
        match kind {
            "publish" => drafted.then_some(Self::Publish),
            "update" if drafted => {
                let draft = &payload["draft"];
                let text = |value: &Value| value.as_str().map(str::to_owned);
                Some(Self::Update {
                    listing: text(&draft["channelListingId"])?,
                    price: Price {
                        minor: safe_integer(&draft["price"]["amountMinor"])?,
                        currency: text(&draft["price"]["currency"])?,
                    },
                    quantity: safe_integer(&draft["quantity"])?,
                })
            }
            "update" => None,
            _ => Some(Self::Delist),
        }
    }
}

/// One listing at eBay, asked as its seller.
struct Selling<'a, 'p, 's> {
    pass: &'a Attempts<'p, 's>,
    ebay: &'a Ebay,
    token: Zeroizing<String>,
    listing: &'a Managed,
    asking: Asking<'a>,
    /// When the attempt has taken longer than its budget lets one take.
    lease: Instant,
}

impl Selling<'_, '_, '_> {
    /// What eBay answers in time. No transaction is open meanwhile.
    async fn ask(&self, call: Call, path: &str) -> Result<Value, Stop> {
        let until = self.lease.min(self.pass.asked);
        let answered = if Instant::now() < until && self.pass.ended.get().is_none() {
            let called = Called::of(&call, path);
            let ask = self.ebay.ask(call, path, &self.token);
            let answered = timeout_at(until, ask).await.unwrap_or(Err(None));
            let told = answered.as_ref().map_err(|status| *status);
            if let Some(line) = refusal::line(self.asking, &called, told) {
                notes::warn(line);
            }
            answered.ok()
        } else {
            None
        };
        if answered.is_none() && Instant::now() >= self.lease {
            return Err(Stop::Overran);
        }
        Ok(offer::said(answered)?)
    }
}

impl Shop for Selling<'_, '_, '_> {
    async fn read(&self) -> Result<Offer, Stop> {
        let path = offer::path(&self.listing.external_offer);
        let said = self.ask(Call::Get, &path).await?;
        Ok(Offer::read(&said))
    }

    async fn change(&self, sku: &str, change: &Change) -> Result<(), Stop> {
        let body = change.body(sku, &self.listing.external_offer);
        let said = self.ask(Call::Post(Some(body)), CHANGE).await?;
        Ok(offer::changed(&said)?)
    }

    async fn end(&self) -> Result<(), Stop> {
        let path = offer::end_path(&self.listing.external_offer);
        let said = self.ask(Call::Post(None), &path).await?;
        Ok(offer::ended(&said)?)
    }

    async fn left(&self) -> Result<Left, Stop> {
        let read = async |handler: &mut Handler<'_>| publication::left(handler, self.listing).await;
        self.pass.on(read).await
    }

    async fn quantity(&self, offer: &Offer, wanted: i64) -> Result<i64, Stop> {
        let listing = self.listing;
        // Orders first, so one recorded in between is held back once too often. One
        // recorded just before may still be missing from the stock count; its stock change
        // then sends the listing again.
        let sold = self
            .pass
            .on(async |handler| publication::sold(handler, listing, offer.sold).await);
        let unread = sold.await?.ok_or(Refusal::NotFound)?;
        let stock = self
            .pass
            .on(async |handler| publishable(handler, &listing.connection, &listing.listing).await);
        let stock = stock.await?.ok_or(Refusal::Unavailable)?;
        let wanted = wanted.min(stock);
        Ok(to_show(wanted, offer.available, unread.units, unread.known))
    }
}
