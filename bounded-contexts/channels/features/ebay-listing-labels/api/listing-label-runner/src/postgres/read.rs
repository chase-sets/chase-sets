//! What a seller has on eBay and in stock now, and which labels could be set
//! (`readListings`).
use super::{
    Halt, READ, on, reserve, settle, standing,
    store::{self, Claim, Stage},
};
use crate::{
    Reason,
    labels::{self, Choice, List, Read},
};
use chase_sets_channels_ebay_listing_check_runner::{
    Keep, Refusal,
    census::{self, Census, Listing},
    offers::{self, Before, Checkpoint, Observed},
    postgres::{
        Pass, budget, by,
        state::State,
        stock::{Identity, matching},
    },
};
use chase_sets_projection_runner::postgres::Handler;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    cell::Cell,
    collections::{BTreeSet, HashMap},
};

pub(super) const ATTEMPTS: i32 = 4;
/// A list that takes longer than this to read is given up, in seconds.
const LIST: f64 = 900.0;
/// A next try to send may still go by the last full read of the seller's listings for this
/// long, in seconds.
const FRESH: f64 = 300.0;
/// The wait before a read that may work is tried again, in seconds.
const AGAIN: f64 = 20.0;

/// What was read so far, and which of those listings eBay calls single
/// (`LabelCheckpoint`). It is stored as text, with its members in the incumbent's order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Kept {
    #[serde(flatten)]
    so_far: Checkpoint,
    single: BTreeSet<String>,
}

pub(super) struct Found {
    pub list: List,
    /// The calls that were reserved for reading it.
    pub reservation: Option<String>,
}

/// Everything that is known before eBay is asked.
struct Standing {
    state: State,
    /// None for a run that still goes by its last full read.
    reservation: Option<String>,
    skus: HashMap<String, String>,
}

/// What eBay says.
struct Said {
    offers: Vec<Observed>,
    listings: Vec<Listing>,
    single: BTreeSet<String>,
}

/// Reads eBay and stock as they are now. None when that did not work, which the run then
/// says itself.
pub(super) async fn listings(
    pass: &Pass<'_, '_>,
    claim: &Claim,
) -> Result<Option<Found>, Halt> {
    let mut reading = Reading {
        pass,
        claim,
        attempts: claim.attempts,
        reservation: claim.reservation.clone(),
    };
    let reason = match reading.read().await {
        Ok(found) => return Ok(Some(found)),
        Err(Halt::For(reason)) => reason,
        Err(halt) => return Err(halt),
    };
    let again =
        reason == Reason::Incomplete && !reading.late() && reading.attempts < ATTEMPTS;
    settle(pass, async |handler: &mut Handler<'_>| {
        if again {
            return claim.postpone(handler, AGAIN, false).await;
        }
        // Nothing was sent for a confirmation that ends here.
        if claim.stage == Stage::Confirmed {
            claim.write(handler, &claim.choices, "not-sent").await?;
        }
        claim.fail(handler, reason.as_str()).await?;
        if let Some(reservation) = &reading.reservation {
            budget::settle(handler, reservation).await?;
        }
        Ok(())
    })
    .await?;
    Ok(None)
}

struct Reading<'a, 'b, 'c> {
    pass: &'a Pass<'b, 'c>,
    claim: &'a Claim,
    attempts: i32,
    reservation: Option<String>,
}

impl Reading<'_, '_, '_> {
    fn late(&self) -> bool {
        self.claim.stage == Stage::Reading && self.claim.asked > LIST
    }

    async fn read(&mut self) -> Result<Found, Halt> {
        let claim = self.claim;
        // An earlier try read everything. Soon after, only stock and the seller's setup are
        // looked at again.
        let fresh = claim.checked.is_some_and(|seconds| seconds <= FRESH);
        if self.late() || self.attempts > ATTEMPTS {
            return Err(Reason::Incomplete.into());
        }
        let before = on(self.pass, async |handler: &mut Handler<'_>| {
            let state = standing(self.pass, handler, claim.seller()).await?;
            if !state.scope.writable || !state.census {
                return Err(Reason::Access.into());
            }
            let mut reservation = claim.reservation.clone();
            if reservation.is_none() && !fresh {
                let reserved = reserve(handler, &state.scope.binding_id).await?;
                claim.start_reading(handler, &reserved).await?;
                reservation = Some(reserved);
            }
            Ok(Standing {
                skus: store::skus(handler, &state.scope.binding_id).await?,
                reservation,
                state,
            })
        })
        .await?;
        self.reservation.clone_from(&before.reservation);
        let kept = claim.checkpoint.as_deref();
        let kept = kept.filter(|_| fresh || claim.checked.is_none());
        let kept: Option<Kept> = kept
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| Reason::Incomplete)?;
        let said = match &before.reservation {
            Some(reservation) => self.ask(&before, reservation, kept).await?,
            None => {
                let kept = kept.ok_or(Reason::Incomplete)?;
                Said {
                    offers: kept.so_far.offers,
                    listings: kept.so_far.legacy.ok_or(Reason::Incomplete)?.listings,
                    single: kept.single,
                }
            }
        };
        let list = on(self.pass, async |handler: &mut Handler<'_>| {
            judged(self.pass, claim, &before, &said, handler).await
        });
        Ok(Found {
            list: list.await?,
            reservation: before.reservation,
        })
    }

    async fn ask(
        &mut self,
        before: &Standing,
        reservation: &str,
        kept: Option<Kept>,
    ) -> Result<Said, Halt> {
        let (pass, open) = (self.pass, Cell::new(false));
        let known = Before {
            resume: kept.as_ref().map(|kept| kept.so_far.clone()),
            links: before
                .state
                .head
                .as_ref()
                .map_or(&[], |head| head.scan.assigned.as_slice()),
            skus: &before.skus,
        };
        let mut keeping = Keeping {
            spending: Spending {
                pass,
                reservation,
                open: &open,
                halted: None,
            },
            claim: self.claim,
            attempts: &mut self.attempts,
            got: kept.as_ref().map_or((0, 0), |kept| got(&kept.so_far)),
            single: kept.map(|kept| kept.single).unwrap_or_default(),
        };
        let token = &before.state.token;
        let reading = async {
            let found = offers::discover(pass.ebay, token, known, &mut keeping).await?;
            let census = census::discover(pass.ebay, token, found.kept, &mut keeping).await?;
            Ok::<_, Refusal>((found.offers, census))
        };
        let read = by(pass.at(READ), &open, reading).await;
        let halted = keeping.spending.halted.take();
        let (offers, census) = came(read, halted)?;
        Ok(Said {
            offers,
            listings: complete(census)?,
            single: keeping.single,
        })
    }
}

/// How far a checkpoint got: the items whose offers were read, and the pages of listings.
fn got(so_far: &Checkpoint) -> (usize, usize) {
    (
        so_far.checked,
        so_far.legacy.as_ref().map_or(0, |legacy| legacy.page),
    )
}

/// What reading came to, where it was not cut off and nothing here stopped it.
pub(super) fn came<T>(
    read: Option<Result<T, Refusal>>,
    halted: Option<Halt>,
) -> Result<T, Halt> {
    match (read, halted) {
        (Some(Ok(read)), _) => Ok(read),
        (_, Some(halt)) => Err(halt),
        (Some(Err(refusal)), None) => Err(refusal.into()),
        (None, None) => Err(Reason::Incomplete.into()),
    }
}

/// Every listing the seller has, or why that is not known.
pub(super) fn complete(census: Census) -> Result<Vec<Listing>, Halt> {
    match census {
        Census::Complete(listings) => Ok(listings),
        Census::Unreadable => Err(Reason::Unreadable.into()),
        Census::NeedsAccess => Err(Reason::Access.into()),
        Census::Deferred => Err(Reason::Incomplete.into()),
    }
}

/// Spends the calls that were reserved, each in a transaction of its own.
pub(super) struct Spending<'a, 'b, 'c> {
    pub pass: &'a Pass<'b, 'c>,
    pub reservation: &'a str,
    /// A transaction is open.
    pub open: &'a Cell<bool>,
    pub halted: Option<Halt>,
}

impl Spending<'_, '_, '_> {
    async fn on<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Halt>,
    ) -> Result<T, Refusal> {
        self.open.set(true);
        let done = on(self.pass, work).await;
        self.open.set(false);
        done.map_err(|halt| {
            self.halted = Some(halt);
            Refusal::Incomplete
        })
    }
}

/// A look keeps nothing of how far it got.
impl Keep for Spending<'_, '_, '_> {
    async fn save(&mut self, _so_far: &Checkpoint) -> Result<(), Refusal> {
        Ok(())
    }

    async fn spend(&mut self) -> Result<bool, Refusal> {
        let reservation = self.reservation;
        // A call eBay may have counted stays counted, whatever comes of the read.
        self.on(async |handler: &mut Handler<'_>| Ok(budget::spend(handler, reservation).await?))
            .await
    }
}

/// Keeps how far a run got, and which listings eBay calls single as their pages come by. A
/// listing with only one variation otherwise looks like one without any.
struct Keeping<'a, 'b, 'c, 'd> {
    spending: Spending<'a, 'b, 'c>,
    claim: &'a Claim,
    attempts: &'d mut i32,
    got: (usize, usize),
    single: BTreeSet<String>,
}

impl Keep for Keeping<'_, '_, '_, '_> {
    async fn save(&mut self, so_far: &Checkpoint) -> Result<(), Refusal> {
        let now = got(so_far);
        let further = now.0 > self.got.0 || now.1 > self.got.1;
        // The listings are read from the first page again.
        if now.1 == 0 {
            self.single.clear();
        }
        self.got = now;
        if further {
            *self.attempts = 1;
        }
        let kept = Kept {
            so_far: so_far.clone(),
            single: self.single.clone(),
        };
        let kept = serde_json::to_string(&kept).map_err(|_| Refusal::Incomplete)?;
        let claim = self.claim;
        self.spending
            .on(async |handler: &mut Handler<'_>| claim.save(handler, &kept, further).await)
            .await
    }

    async fn spend(&mut self) -> Result<bool, Refusal> {
        self.spending.spend().await
    }

    fn page(&mut self, body: &Value) {
        self.single.extend(labels::single(body));
    }
}

/// Settles what earlier labels came to, and says which listings can get one now.
async fn judged(
    pass: &Pass<'_, '_>,
    claim: &Claim,
    before: &Standing,
    said: &Said,
    handler: &mut Handler<'_>,
) -> Result<List, Halt> {
    let state = standing(pass, handler, claim.seller()).await?;
    let (now, then) = (&state.scope, &before.state.scope);
    if now.binding_id != then.binding_id || now.setup_generation != then.setup_generation {
        return Err(Reason::Incomplete.into());
    }
    if before.reservation.is_some() {
        settled(handler, &claim.connection, &said.listings).await?;
    }
    let offered = said.offers.iter().map(|one| Identity {
        product: one.offer.product.as_deref(),
        variation: &one.offer.variation,
        certificate: one.offer.certificate.as_deref(),
    });
    let items = said.listings.iter().flat_map(|listing| &listing.items);
    let others = items.map(|item| Identity {
        product: item.product.as_deref(),
        variation: item.variation.as_deref().unwrap_or_default(),
        certificate: item.certificate.as_deref(),
    });
    let identities: Vec<_> = offered.chain(others).collect();
    let stock = matching(handler, &claim.account, &state.setup, &identities).await?;
    let waiting = store::open(handler, &claim.connection).await?;
    let list = labels::judge(&Read {
        scope: &state.scope,
        offers: &said.offers,
        stock: &stock,
        previous: state.head.as_ref().map(|head| &head.scan),
        listings: &said.listings,
        single: &said.single,
        waiting: &waiting,
    })?;
    Ok(list)
}

/// Settles every label whose listing says what became of it.
pub(super) async fn settled(
    handler: &Handler<'_>,
    connection: &str,
    listings: &[Listing],
) -> Result<(), Halt> {
    let listed = listings.iter();
    let listed: HashMap<_, _> = listed.map(|it| (it.listing_id.as_str(), it)).collect();
    let open = store::open(handler, connection).await?;
    let known: Vec<_> = open
        .iter()
        .filter_map(|sent| {
            let status = labels::settled(sent, &listed)?;
            Some((sent.listing_id.as_str(), status))
        })
        .collect();
    Ok(store::settle(handler, connection, &known).await?)
}

/// The choices of a run that a list still has, and those it has not. A key names the listing,
/// the item and the label, so what changed since the seller looked is left out.
pub(super) fn current(choices: &[Choice], list: &List) -> (Vec<Choice>, Vec<Choice>) {
    let now: BTreeSet<&str> = list.choices.iter().map(|it| it.key.as_str()).collect();
    let choices = choices.iter().cloned();
    choices.partition(|choice| now.contains(choice.key.as_str()))
}
