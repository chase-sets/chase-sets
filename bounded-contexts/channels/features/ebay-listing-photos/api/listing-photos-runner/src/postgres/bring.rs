//! The photos of one seller's cards: which drafts can take them, what eBay has, and one photo
//! after another (`processListingPhotos` and `bring`).
//!
//! The incumbent does all of it in one go. Here a pass is bounded, so what a claim still has to
//! do is kept in this process until the next one, and the cards stay held meanwhile.
use super::{Photos, fetch::Picture, slabs, store::Claim};
use crate::listed::{self, Brought, Missed, READS_PER_DAY};
use chase_sets_channels_ebay::Listings;
use chase_sets_channels_ebay_listing_check_runner::postgres::{Pass, budget};
use chase_sets_channels_ebay_listing_label_runner::{
    Reason,
    postgres::reading::{Halt, on, reserve, settle, standing},
};
use chase_sets_marketplace_listing_photos::{
    draft::{Draft, IsCard, Outcome},
    limits::Limits,
    postgres::{Fault, Given, add, read},
};
use chase_sets_projection_runner::{
    notes,
    postgres::{Error, Handler, append::Context},
};
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    time::Duration,
};
use tokio::time::{Instant, timeout};
use url::Url;

/// `readMs`
pub(crate) const READ: Duration = Duration::from_secs(30);
/// `waits`: how long a card waits after each try that did not work, in seconds. After the last
/// one it is given up.
pub(crate) const WAITS: [f64; 3] = [60.0, 300.0, 1200.0];
/// No photo is asked for, or made and kept, once the pass is this old.
pub(crate) const BEGIN: Duration = Duration::from_secs(25);

const INCOMPLETE: &str = "incomplete";
const NO_DRAFT: &str = "no-draft";
const CLOSED: &str = "closed";

/// What is left of a claim.
pub(crate) struct Work {
    limits: Limits,
    cards: VecDeque<Card>,
}

/// A card that is to get the photos of its listing.
struct Card {
    claim: Claim,
    context: Context,
    /// Those that are not here yet, in the order buyers see them.
    wanted: VecDeque<Wanted>,
    /// One that was read, and is not in the draft yet.
    read: Option<(Wanted, Picture)>,
    /// The slab its draft was found by, which the draft must still be of.
    slab: Option<slabs::Identity>,
    brought: Vec<Brought>,
    missed: Vec<Missed>,
    /// How many more the draft can take.
    room: usize,
    left_out: usize,
}

struct Wanted {
    address: Url,
    source: String,
    position: usize,
}

/// Brings in photos for the seller who waits longest, or goes on with `kept`. What is left when
/// the pass is too old to begin another is returned.
pub(super) async fn work(
    pass: &Pass<'_, '_>,
    photos: &Photos,
    kept: Option<Work>,
) -> Result<Option<Work>, Error> {
    let (seller, begun) = match kept {
        Some(work) => (seller_of(&work), Ok(work)),
        None => {
            let environment = pass.ebay.environment().as_str();
            let claimed = on(pass, async |handler: &mut Handler<'_>| {
                Ok(Claim::take(handler, environment).await?)
            });
            let claims = claimed.await.map_err(Halt::error)?;
            let Some(first) = claims.first() else {
                return Ok(None);
            };
            (first.connection.clone(), begin(pass, claims).await)
        }
    };
    let mut came = false;
    let ended = match begun {
        Ok(mut work) => {
            let went = go(pass, photos, &mut work, &mut came).await;
            went.map(|()| (!work.cards.is_empty()).then_some(work))
        }
        Err(halt) => Err(halt),
    };
    let (left, came) = match ended {
        Ok(left) => (left, Ok(came)),
        Err(Halt::Failed(error)) => (None, Err(error)),
        // Another worker has the cards, or the connection ended.
        Err(_) => (None, Ok(came)),
    };
    pass.note(format!("listing photos {seller}"), came);
    Ok(left)
}

fn seller_of(work: &Work) -> String {
    let first = work.cards.front();
    first.map_or_else(String::new, |card| card.claim.connection.clone())
}

/// What there is to do for these cards. Drafts first: Marketplace makes a card's draft a little
/// after the card, and eBay is asked only for the photos of drafts that can take them.
async fn begin(pass: &Pass<'_, '_>, claims: Vec<Claim>) -> Result<Work, Halt> {
    let mut work = Work {
        limits: chase_sets_marketplace_listing_photos::limits::LAUNCH,
        cards: VecDeque::new(),
    };
    let Some(account) = claims.first().map(|claim| claim.account.clone()) else {
        return Ok(work);
    };
    let ids: Vec<_> = claims.iter().map(|claim| claim.draft.as_str()).collect();
    let (limits, drafts) = pass
        .beyond(async |steps| read(steps, &account, &ids).await)
        .await?;
    work.limits = limits;
    // A draft found by its slab must still be the only one, however old the list is by now.
    let matched = match claims.iter().find(|claim| claim.matched) {
        Some(claim) => {
            on(pass, async |handler: &mut Handler<'_>| {
                Ok(slabs::read(handler, claim.seller()).await?)
            })
            .await?
        }
        None => Vec::new(),
    };
    let slab_of = |claim: &Claim| {
        let is_it =
            |it: &&slabs::SlabDraft| it.listing_id == claim.listing && it.draft_id == claim.draft;
        matched.iter().find(is_it).map(slabs::SlabDraft::slab)
    };
    let mut ready = Vec::new();
    for claim in claims {
        match drafts.get(&claim.draft) {
            Some(draft) if !draft.open => decline(pass, &claim, CLOSED).await?,
            Some(draft) if !claim.matched || slab_of(&claim).is_some() => {
                ready.push((claim, draft))
            }
            _ => decline(pass, &claim, NO_DRAFT).await?,
        }
    }
    if ready.is_empty() {
        return Ok(work);
    }
    let listed = match ask(pass, &ready).await {
        Ok(listed) => listed,
        Err(Halt::For(reason)) => {
            for (claim, _) in ready {
                decline(pass, &claim, reason.as_str()).await?;
            }
            return Ok(work);
        }
        Err(halt) => return Err(halt),
    };
    for (claim, draft) in ready {
        let reason = match listed.get(&claim.listing) {
            None => "not-listed",
            Some(addresses) if addresses.is_empty() => "no-photos",
            // A worker that stopped while it held the card used up a try as well.
            Some(_) if spent(&claim) => INCOMPLETE,
            Some(addresses) => match card(&claim, draft, addresses, &work.limits) {
                Ok(card) => {
                    let slab = slab_of(&claim);
                    work.cards.push_back(Card { slab, ..card });
                    continue;
                }
                Err(_) => INCOMPLETE,
            },
        };
        decline(pass, &claim, reason).await?;
    }
    Ok(work)
}

fn spent(claim: &Claim) -> bool {
    usize::try_from(claim.attempts).is_ok_and(|attempts| attempts > WAITS.len() + 1)
}

/// The photos of every one of these listings in one read, or why eBay could not be asked.
async fn ask(
    pass: &Pass<'_, '_>,
    ready: &[(Claim, &Draft)],
) -> Result<HashMap<String, Vec<Url>>, Halt> {
    let Some((first, _)) = ready.first() else {
        return Ok(HashMap::new());
    };
    let (state, reservation) = on(pass, async |handler: &mut Handler<'_>| {
        let state = standing(pass, handler, first.seller()).await?;
        if !state.census {
            return Err(Reason::Access.into());
        }
        // These reads have their own small daily number and still count toward what all sellers
        // may ask of eBay.
        let name = format!("photos:{}", state.scope.binding_id);
        let reserved = reserve(handler, &name, READS_PER_DAY, 1).await?;
        Ok((state, reserved))
    })
    .await?;
    let read = async {
        let spent = on(pass, async |handler: &mut Handler<'_>| {
            Ok(budget::spend(handler, &reservation).await?)
        });
        if !spent.await? {
            return Err(Reason::Incomplete.into());
        }
        let ids: Vec<_> = ready
            .iter()
            .map(|(claim, _)| claim.listing.as_str())
            .collect();
        let asked = pass
            .ebay
            .listings(Listings::Search, &state.token, listed::asked(&ids));
        let (status, body) = match timeout(READ, asked).await {
            Ok(Some(answer)) => answer,
            _ => return Err(Reason::Incomplete.into()),
        };
        answered(status, &body, &ids).map_err(Halt::For)
    }
    .await;
    if let Err(Halt::For(reason)) = &read {
        notes::warn(format_args!(
            "[channels] the photos of a seller's eBay listings could not be read connection={} reason={}",
            first.connection,
            reason.as_str()
        ));
    }
    settle(pass, async |handler: &mut Handler<'_>| {
        Ok(budget::settle(handler, &reservation).await?)
    })
    .await?;
    read
}

pub(crate) fn answered(
    status: u16,
    body: &Value,
    ids: &[&str],
) -> Result<HashMap<String, Vec<Url>>, Reason> {
    match status {
        200 => listed::photos(body, ids).ok_or(Reason::Unreadable),
        429 | 500.. => Err(Reason::Incomplete),
        _ => Err(Reason::Unreadable),
    }
}

/// Which photos are still to come. One the seller has since removed from the draft can come
/// again, because they asked again.
fn card(claim: &Claim, draft: &Draft, addresses: &[Url], limits: &Limits) -> Result<Card, Error> {
    let shown = draft.shown();
    let mut brought = claim.brought()?;
    brought.retain(|photo| shown.contains(&photo.photo));
    let mut here: BTreeSet<_> = brought.iter().map(|photo| photo.source.clone()).collect();
    let mut wanted = VecDeque::new();
    for (address, position) in addresses.iter().zip(1..) {
        let source = listed::source(address);
        if here.insert(source.clone()) {
            wanted.push_back(Wanted {
                address: address.clone(),
                source,
                position,
            });
        }
    }
    Ok(Card {
        context: claim.context()?,
        claim: claim.clone(),
        wanted,
        read: None,
        slab: None,
        brought,
        missed: Vec::new(),
        room: draft.room(limits),
        left_out: 0,
    })
}

/// Takes one card after another for as long as the pass is young enough to begin something. One
/// that fails waits for its next try and does not stop the others.
async fn go(
    pass: &Pass<'_, '_>,
    photos: &Photos,
    work: &mut Work,
    came: &mut bool,
) -> Result<(), Halt> {
    while let Some(card) = work.cards.front_mut() {
        if Instant::now() >= pass.at(BEGIN) {
            break;
        }
        let ended = match next(pass, photos, &work.limits, card, came).await {
            Ok(ended) => ended,
            Err(Halt::Failed(_)) if !pass.over() => {
                give_up(pass, &card.claim, INCOMPLETE).await?;
                notes::warn(format_args!(
                    "[channels] the photos of an eBay listing were not brought in connection={} listing={}",
                    card.claim.connection, card.claim.listing
                ));
                true
            }
            Err(halt) => return Err(halt),
        };
        if ended {
            work.cards.pop_front();
        }
    }
    Ok(())
}

/// Does the next thing for a card, and says whether it was the last: reads one photo, puts one
/// into the draft, or says what came of all of them.
async fn next(
    pass: &Pass<'_, '_>,
    photos: &Photos,
    limits: &Limits,
    card: &mut Card,
    came: &mut bool,
) -> Result<bool, Halt> {
    if card.room == 0 {
        card.left_out += card.wanted.len();
        card.wanted.clear();
    }
    let claim = &card.claim;
    if card.read.is_none() && card.wanted.is_empty() {
        return end(pass, card).await.map(|()| true);
    }
    on(pass, async |handler: &mut Handler<'_>| {
        claim.keep(handler).await
    })
    .await?;
    let Some((wanted, picture)) = card.read.take() else {
        if let Some(wanted) = card.wanted.pop_front() {
            match photos.servers.picture(&wanted.address, limits.upload).await {
                Ok(picture) => card.read = Some((wanted, picture)),
                Err(miss) => card.missed.push(Missed {
                    position: wanted.position,
                    reason: miss.reason(),
                }),
            }
        }
        return Ok(false);
    };
    let is_card = card.slab.as_ref();
    let is_card = is_card.map(|slab| move |graded: &Value| slabs::is_of(graded, slab));
    let given = Given {
        account: &claim.account,
        listing: &claim.draft,
        body: &picture.body,
        content_type: &picture.kind,
        is_card: is_card.as_ref().map(|is_card| is_card as IsCard<'_>),
    };
    let context = &card.context;
    let added = pass.beyond(
        async |steps| match add(steps, &photos.studio, context, given).await {
            Ok(outcome) => Ok(Ok(outcome)),
            Err(Fault::Studio(miss)) => Ok(Err(miss)),
            Err(Fault::Database(error)) => Err(error),
        },
    );
    let outcome = match added.await? {
        Ok(outcome) => outcome,
        Err(miss) => {
            notes::warn(format_args!(
                "[channels] a photo of an eBay listing was not kept connection={} listing={} code={}",
                claim.connection,
                claim.listing,
                miss.code()
            ));
            give_up(pass, claim, INCOMPLETE).await?;
            return Ok(true);
        }
    };
    let missed = |reason| Missed {
        position: wanted.position,
        reason,
    };
    match outcome {
        Outcome::Closed => {
            give_up(pass, claim, CLOSED).await?;
            return Ok(true);
        }
        // The seller changed the number, so this is no longer the draft of that eBay listing.
        Outcome::OtherCard => {
            give_up(pass, claim, NO_DRAFT).await?;
            return Ok(true);
        }
        Outcome::Full => {
            card.room = 0;
            card.left_out += 1;
        }
        Outcome::TooLarge => card.missed.push(missed("too-large")),
        Outcome::Unreadable => card.missed.push(missed("unreadable")),
        Outcome::Added(photo) => {
            card.room -= 1;
            *came = true;
            save(pass, card, wanted, photo).await?;
        }
        Outcome::Known(photo) => save(pass, card, wanted, photo).await?,
    }
    Ok(false)
}

/// Keeps that a photo is in the draft.
async fn save(
    pass: &Pass<'_, '_>,
    card: &mut Card,
    wanted: Wanted,
    photo: String,
) -> Result<(), Halt> {
    card.brought.push(Brought {
        source: wanted.source,
        position: wanted.position,
        photo,
    });
    let (claim, brought) = (&card.claim, &card.brought);
    settle(pass, async |handler: &mut Handler<'_>| {
        claim.save(handler, brought).await
    })
    .await
}

/// Says what came of a card's photos. Where eBay's picture server was busy for one of them, a
/// later try may find better.
async fn end(pass: &Pass<'_, '_>, card: &Card) -> Result<(), Halt> {
    let claim = &card.claim;
    let busy = card
        .missed
        .iter()
        .any(|missed| missed.reason == "unavailable");
    let wait = wait(claim.attempts).filter(|_| busy);
    let left_out = i32::try_from(card.left_out).map_err(|_| Error::State)?;
    settle(pass, async |handler: &mut Handler<'_>| match wait {
        Some(seconds) => claim.postpone(handler, seconds).await,
        None => claim.finish(handler, &card.missed, left_out).await,
    })
    .await
}

/// How long a card waits after this many tries, or None when it is not tried again.
pub(crate) fn wait(attempts: i32) -> Option<f64> {
    let tried = usize::try_from(attempts).ok()?.checked_sub(1)?;
    WAITS.get(tried).copied()
}

/// `give_up` for a card that nothing was done for in this claim. One that was taken up too often
/// already is not tried again, whatever stood in its way this time.
async fn decline(pass: &Pass<'_, '_>, claim: &Claim, reason: &str) -> Result<(), Halt> {
    let reason = if spent(claim) { INCOMPLETE } else { reason };
    give_up(pass, claim, reason).await
}

/// What a later try may find better is tried again, with longer waits.
async fn give_up(pass: &Pass<'_, '_>, claim: &Claim, reason: &str) -> Result<(), Halt> {
    let again = [INCOMPLETE, NO_DRAFT].contains(&reason);
    let wait = wait(claim.attempts).filter(|_| again);
    settle(pass, async |handler: &mut Handler<'_>| match wait {
        Some(seconds) => claim.postpone(handler, seconds).await,
        None => claim.fail(handler, reason).await,
    })
    .await
}
