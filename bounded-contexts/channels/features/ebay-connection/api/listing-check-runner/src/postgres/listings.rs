//! The listings a seller asked for that eBay does not have yet
//! (`ebay-publication/api/new-listings.ts`).
use super::{Pass, Stop, context, get, now, sales, sales::Since, state, whole_ms};
use crate::{
    Refusal,
    draft::{self, Refused},
    judge::{self, Facts, New, Stopped, judge},
    matching::{Assignment, Link, Scan},
    sha256, sku,
};
use chase_sets_channels_desired_state_runner::{
    compose::{Connection, EBAY, channel_listing},
    postgres::{buffer, presented, publishable_units, settings},
};
use chase_sets_channels_ebay_setup_check_runner::{postgres::problems, problems::Problem};
use chase_sets_channels_outbound_operations_runner::postgres::{
    held::{self, Cutover},
    writers::ConnectionHealth,
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{self, Context},
};
use chrono::{DateTime, Utc};
use futures_util::future::join_all;
use serde_json::Value;
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio::time::Instant;
use zeroize::Zeroizing;

/// Tries before the seller is told eBay does not answer, a little over four hours in.
const MOST: i32 = 12;
const LANES: usize = 5;
/// New listings start until the pass is this old. The incumbent, which nothing ends, starts
/// them for 45 seconds.
pub(crate) const STARTED: Duration = Duration::from_secs(20);
/// None is put up for sale after this, so that what eBay has is recorded within the pass.
/// A draft waits for a later one.
pub(crate) const PUBLISHED: Duration = Duration::from_secs(45);
const ROWS: i64 = 100;
const LEASE_SECONDS: f64 = 300.0;
/// How often a listing that waits for a working eBay setup is looked at.
const SETUP_SECONDS: f64 = 600.0;

/// A worker that dies gives them back when the lease ends.
pub(crate) const CLAIM: &str = "WITH claim AS (SELECT gen_random_uuid() AS lease),
     next AS (SELECT queued.connection_id FROM channels_ebay_new_listings queued
       JOIN channels_connection_facts connection ON connection.connection_id=queued.connection_id
         AND connection.environment=$1 AND connection.status='active'
       WHERE queued.due_at<=now() ORDER BY queued.due_at,queued.connection_id LIMIT 1),
     due AS (SELECT queued.connection_id,queued.listing_id FROM channels_ebay_new_listings queued JOIN next USING(connection_id)
       WHERE queued.due_at<=now() ORDER BY queued.due_at,queued.listing_id LIMIT $2 FOR UPDATE OF queued SKIP LOCKED)
     UPDATE channels_ebay_new_listings queued SET lease_id=claim.lease,attempts=queued.attempts+1,
       due_at=now()+make_interval(secs=>$3)
     FROM due,claim WHERE queued.connection_id=due.connection_id AND queued.listing_id=due.listing_id
     RETURNING queued.connection_id AS \"connectionId\",queued.account_id AS \"accountId\",queued.listing_id AS \"listingId\",
       queued.photos,queued.context,queued.attempts,queued.publishing_at AS \"publishingAt\",claim.lease::text AS lease";
/// The moment from which a sale on eBay counts. Kept from the first try, whose answer may
/// have been lost.
pub(crate) const START: &str = "UPDATE channels_ebay_new_listings SET publishing_at=coalesce(publishing_at,clock_timestamp())
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3::text::uuid AND due_at>clock_timestamp()
     RETURNING publishing_at AS \"publishingAt\"";
pub(crate) const REFUSE: &str = "UPDATE channels_ebay_new_listings SET due_at=NULL,lease_id=NULL,publishing_at=NULL,reason=$4,message=$5
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3::text::uuid";
pub(crate) const POSTPONE: &str =
    "UPDATE channels_ebay_new_listings SET lease_id=NULL,due_at=now()+make_interval(secs=>$4),
       attempts=attempts-CASE WHEN $5 THEN 1 ELSE 0 END
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3::text::uuid";
/// Until the seller's eBay setup works again. eBay has said there is no listing of an earlier
/// try, so nothing is looked for until then, and the listing starts over with all its tries.
pub(crate) const AWAIT: &str = "UPDATE channels_ebay_new_listings SET lease_id=NULL,due_at=now()+make_interval(secs=>$4),attempts=0,publishing_at=NULL
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3::text::uuid";
/// Everything the seller has waiting, because none of it can be sent yet.
pub(crate) const POSTPONE_ALL: &str =
    "UPDATE channels_ebay_new_listings SET lease_id=NULL,due_at=now()+make_interval(secs=>$3),
       attempts=attempts-CASE WHEN lease_id=$2::text::uuid THEN 1 ELSE 0 END
     WHERE connection_id=$1 AND (lease_id=$2::text::uuid OR due_at<=now())";
pub(crate) const DROP: &str = "DELETE FROM channels_ebay_new_listings WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3::text::uuid";
pub(crate) const CHECK: &str = "SELECT state FROM channels_ebay_listing_checks WHERE binding_id=$1";
/// The graded cards the last finished check saw for sale on eBay, whatever the seller answered
/// about them. Null when there is no such check to read: none ran, or its list is shown
/// beside a confirmation that failed.
pub(crate) const LISTED: &str = "SELECT CASE WHEN result ? 'rows' AND NOT result ? 'state' THEN COALESCE((
       SELECT jsonb_agg(jsonb_build_object('certificate',seen->>'certificate','title',seen->>'title'))
       FROM jsonb_array_elements((result->'rows')||COALESCE(result#>'{legacy,rows}','[]')) seen
       WHERE seen->>'certificate' IS NOT NULL AND seen->>'quantity' IS DISTINCT FROM '0' AND NOT seen ? 'ended'
     ),'[]') END AS listed
     FROM channels_ebay_listing_checks WHERE binding_id=$1";
/// eBay stops naming an offer's SKU once it sells out, so the next check looks these up
/// itself.
pub(crate) const REMEMBER: &str =
    "UPDATE channels_ebay_listing_checks SET skus=skus||$2::text::jsonb WHERE binding_id=$1";
pub(crate) const FACTS: &str = "SELECT listing.*,COALESCE(availability.status,'available') AS seller_availability_status,
       item.total_quantity,item.storage_location_id,
       settings.publish_quantity_cap,settings.low_stock_withhold_units,
       allocation.mode AS allocation_mode,allocation.partitions AS allocation_partitions,
       (SELECT COALESCE(SUM(hold.quantity),0) FROM channels_inventory_hold_facts hold
         WHERE hold.item_id=listing.inventory_item_id AND hold.status='active') AS held_quantity,
       ARRAY(SELECT category.category_id FROM channels_catalog_item_category_facts category
         WHERE category.catalog_item_id=listing.catalog_item_id AND category.assigned ORDER BY category.category_id) AS category_ids,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('categoryId', category.category_id,
           'gameName', category_fact.ebay_game_name) ORDER BY category.category_id)
         FROM channels_catalog_item_category_facts category
         LEFT JOIN channels_catalog_category_facts category_fact ON category_fact.category_id=category.category_id
         WHERE category.catalog_item_id=listing.catalog_item_id AND category.assigned), '[]'::jsonb) AS ebay_game_categories,
       ARRAY(SELECT reference.external_key FROM channels_external_product_reference_facts reference
         WHERE reference.provider_key='ebay' AND reference.link_state='linked'
           AND reference.catalog_item_id=listing.catalog_item_id
           AND reference.selected_option_key=listing.selected_option_key ORDER BY reference.external_key) AS products
     FROM channels_listing_publication_facts listing
     LEFT JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id AND item.account_id=listing.account_id
     LEFT JOIN channels_inventory_allocation_facts allocation ON allocation.item_id=listing.inventory_item_id
       AND allocation.account_id=listing.account_id
     LEFT JOIN channels_connection_publication_settings settings ON settings.connection_id=$2
     LEFT JOIN channels_seller_availability_facts availability ON availability.account_id=listing.account_id
     WHERE listing.account_id=$1 AND listing.listing_id=ANY($3::text[])
     ORDER BY listing.item_title,listing.listing_id";

/// One seller's oldest waiting listings, which this pass took.
struct Claim {
    connection: String,
    account: String,
    lease: String,
    rows: Vec<Waiting>,
}

struct Waiting {
    listing: String,
    photos: Value,
    context: Option<Context>,
    attempts: i32,
    /// When an earlier try may have put it up for sale.
    publishing: Option<DateTime<Utc>>,
}

/// What a listing should say on eBay now, or what stops it.
#[derive(PartialEq, Eq)]
struct Work {
    item: String,
    listing: Result<New, Stopped>,
}

struct Wanted {
    token: Zeroizing<String>,
    works: HashMap<String, Work>,
}

/// A listing eBay has now.
struct Sent<'a> {
    listing: &'a str,
    item: &'a str,
    offer: String,
    /// eBay's own number for it.
    external: String,
    publishing: DateTime<Utc>,
    context: &'a Context,
}

/// What becomes of a listing that was not sent.
enum Next {
    /// It has nothing to wait for: the seller's page says why, or it sold meanwhile.
    Drop,
    /// The seller has to look at it, with eBay's words for why.
    Refuse(&'static str, Option<String>),
    /// Later, by so many seconds. One that never started is not counted as tried.
    Postpone { seconds: f64, uncounted: bool },
    /// Once the seller's eBay setup works again. The seller asked for it and only that is in
    /// the way, so it stays asked for.
    Await,
}

impl Next {
    /// Looked at again from the start.
    const AGAIN: Self = Self::Postpone {
        seconds: 0.0,
        uncounted: false,
    };
}

enum Came<'a> {
    Sent(Sent<'a>),
    Left(Next),
}

enum Trouble {
    Refused(Refused),
    Failed(Error),
}

impl From<Refused> for Trouble {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

impl From<Error> for Trouble {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// Sends one seller's waiting listings to eBay (`processNewListings`).
pub(crate) async fn run(pass: &Pass<'_, '_>) -> Result<(), Error> {
    let environment = pass.ebay.environment();
    let claimed = pass
        .on(async |handler: &mut Handler<'_>| Ok(take(handler, environment.as_str()).await?))
        .await;
    let Some(claim) = usable(claimed)? else {
        return Ok(());
    };
    let whole = format!("new listings of {}", claim.connection);
    let listings: Vec<&str> = claim.rows.iter().map(|row| row.listing.as_str()).collect();
    let work = pass
        .on(async |handler: &mut Handler<'_>| wanted(pass, handler, &claim, &listings).await)
        .await;
    let work = match usable(work) {
        Ok(Some(work)) => work,
        Ok(None) => {
            pass.note(whole, postpone_all(pass, &claim).await.map(|()| false));
            return Ok(());
        }
        Err(error) => {
            pass.note(whole, Err(error));
            return Ok(());
        }
    };
    let waiting = RefCell::new(claim.rows.iter());
    let sent = RefCell::new(Vec::new());
    let started = RefCell::new(HashSet::new());
    let until = pass.at(STARTED);
    let lanes = (0..LANES).map(|_| async {
        // What is left once the pass must end is given back when the lease ends.
        while !pass.over() {
            let Some(row) = waiting.borrow_mut().next() else {
                break;
            };
            let next = match (work.works.get(&row.listing), &row.context) {
                (None, _) => Next::Drop,
                (_, None) => {
                    pass.note(named(&row.listing), Err(Error::State));
                    continue;
                }
                (Some(work), Some(_))
                    if Instant::now() > until || started.borrow().contains(&work.item) =>
                {
                    // One copy has one SKU on eBay, so a second listing of it waits for the
                    // first.
                    Next::Postpone {
                        seconds: 0.0,
                        uncounted: true,
                    }
                }
                (Some(wanted), Some(context)) => {
                    started.borrow_mut().insert(&wanted.item);
                    match send(pass, &claim, (row, context), &work.token, wanted).await {
                        Ok(Came::Sent(offer)) => {
                            sent.borrow_mut().push(offer);
                            continue;
                        }
                        Ok(Came::Left(next)) => next,
                        Err(error) => {
                            pass.note(named(&row.listing), Err(error));
                            continue;
                        }
                    }
                }
            };
            let left = leave(pass, &claim, &row.listing, &next).await;
            pass.note(named(&row.listing), left.map(|()| false));
        }
    });
    join_all(lanes).await;
    let sent = sent.into_inner();
    if sent.is_empty() {
        return Ok(());
    }
    let recorded = record(pass, &claim, &sent).await;
    for offer in &sent {
        pass.note(named(offer.listing), recorded);
    }
    Ok(())
}

fn named(listing: &str) -> String {
    format!("new listing {listing}")
}

/// The seller's eBay access or setup cannot be used right now, which a later try may find
/// fixed.
fn usable<T>(came: Result<Option<T>, Stop>) -> Result<Option<T>, Error> {
    match came {
        Ok(came) => Ok(came),
        Err(Stop::Refused(_)) => Ok(None),
        Err(Stop::Failed(error)) => Err(error),
    }
}

async fn take(handler: &Handler<'_>, environment: &str) -> Result<Option<Claim>, Error> {
    let rows = handler
        .rows(CLAIM, &[&environment, &ROWS, &LEASE_SECONDS])
        .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let waiting = rows.iter().map(|row| {
        let publishing: Option<DateTime<Utc>> = get(row, "publishingAt")?;
        Ok(Waiting {
            listing: get(row, "listingId")?,
            photos: get(row, "photos")?,
            context: context(&get(row, "context")?),
            attempts: get(row, "attempts")?,
            publishing: publishing.map(whole_ms).transpose()?,
        })
    });
    Ok(Some(Claim {
        connection: get(first, "connectionId")?,
        account: get(first, "accountId")?,
        lease: get(first, "lease")?,
        rows: waiting.collect::<Result<_, Error>>()?,
    }))
}

/// The seller's setup and last check, the state of the one after it, and what is wrong with
/// the setup.
async fn standing(
    pass: &Pass<'_, '_>,
    handler: &Handler<'_>,
    claim: &Claim,
) -> Result<(state::State, Option<String>, Vec<Problem>), Stop> {
    let (account, connection) = (&claim.account, &claim.connection);
    let state = state::read(pass, handler, account, connection).await?;
    let check = handler.rows(CHECK, &[&state.scope.binding_id]).await?;
    let check = check.first().map(|row| get(row, "state")).transpose()?;
    let wrong = problems(handler, account, connection, state.scope.setup_generation).await?;
    Ok((state, check, wrong.ok_or(Refusal::InvalidSelection)?))
}

/// The check that links can be added to: a finished one of the setup in use now.
fn finished<'a>(state: &'a state::State, check: Option<&str>) -> Option<&'a Scan> {
    let scan = &state.head.as_ref()?.scan;
    let stands = scan.connection_id == state.scope.connection_id
        && scan.setup_generation == state.scope.setup_generation
        && check.is_none_or(|state| state == "complete");
    stands.then_some(scan)
}

/// The certificates of [`LISTED`], or None without a check that says.
async fn listed(handler: &Handler<'_>, binding: &str) -> Result<Option<HashSet<String>>, Error> {
    let rows = handler.rows(LISTED, &[&binding]).await?;
    let slabs: Option<Value> = match rows.first() {
        Some(row) => get(row, "listed")?,
        None => None,
    };
    let Some(slabs) = slabs else {
        return Ok(None);
    };
    let slabs = slabs.as_array().ok_or(Error::State)?.iter();
    let certificates = slabs.map(|slab| slab["certificate"].as_str().map(str::to_owned));
    let certificates: Option<_> = certificates.collect();
    certificates.map(Some).ok_or(Error::State)
}

/// What these listings should say on eBay right now, or None while eBay may not be changed
/// (`readWork`). One without facts is in no answer.
async fn wanted(
    pass: &Pass<'_, '_>,
    handler: &mut Handler<'_>,
    claim: &Claim,
    listings: &[&str],
) -> Result<Option<Wanted>, Stop> {
    let (connection, account) = (&claim.connection, &claim.account);
    let (state, check, problems) = standing(pass, handler, claim).await?;
    let settings = settings(handler, connection).await?;
    let listed = listed(handler, &state.scope.binding_id).await?;
    let at = append::now()?;
    let killed = held::kill_switch(handler, &at).await?;
    let holds = held::sources(
        handler,
        &mut ConnectionHealth,
        Cutover::Read,
        killed.as_ref(),
        (connection, EBAY),
        &at,
    )
    .await?;
    // What the seller has on eBay outside the Inventory API must be known as well.
    let scan = finished(&state, check.as_deref())
        .filter(|scan| !scan.unidentified && scan.legacy.as_deref() == Some("complete"))
        .filter(|_| state.scope.writable && holds.is_empty())
        .cloned();
    let (Some(scan), Some(listed), Some(settings)) = (scan, listed, settings) else {
        return Ok(None);
    };
    let scope = judge::Scope {
        connection: Connection {
            id: connection.clone(),
            account: account.clone(),
            provider: EBAY.into(),
            active: true,
        },
        settings,
        setup: state.setup,
        problems,
        scan,
        listed,
    };
    let buffer = buffer(handler).await?;
    let rows = handler
        .rows(FACTS, &[account, connection, &listings])
        .await?;
    let works = rows.iter().map(|row| {
        let units = [
            get(row, "publish_quantity_cap")?,
            get(row, "low_stock_withhold_units")?,
        ];
        let quantity = publishable_units(row, connection, units, buffer)?;
        let facts = Facts {
            listing_id: get(row, "listing_id")?,
            listing: presented(row, get(row, "category_ids")?, quantity)?,
            item_id: get(row, "inventory_item_id")?,
            storage: get(row, "storage_location_id")?,
            products: get(row, "products")?,
            games: games(&get(row, "ebay_game_categories")?),
        };
        let listing = judge(&scope, &facts);
        let item = facts.item_id;
        Ok((facts.listing_id, Work { item, listing }))
    });
    Ok(Some(Wanted {
        token: state.token,
        works: works.collect::<Result<_, Error>>()?,
    }))
}

/// The card's categories with the name Catalog gives each one's game on eBay.
fn games(stored: &Value) -> Vec<(String, Option<String>)> {
    let text = |row: &Value, name: &str| row[name].as_str().map(str::to_owned);
    let rows = stored.as_array().into_iter().flatten();
    rows.filter_map(|row| Some((text(row, "categoryId")?, text(row, "gameName"))))
        .collect()
}

async fn send<'a>(
    pass: &Pass<'_, '_>,
    claim: &Claim,
    (row, context): (&'a Waiting, &'a Context),
    token: &str,
    work: &'a Work,
) -> Result<Came<'a>, Error> {
    // eBay may have published the listing without its answer arriving.
    let mut unknown = row.publishing.is_some();
    if !unknown && work.listing == Err(Stopped::Setup) {
        return Ok(Came::Left(Next::Await));
    }
    // Until the last try, such a listing may be up without eBay showing it to us yet.
    let unsettled = unknown && row.attempts < MOST;
    let trying = attempt(pass, claim, (row, context), token, work, &mut unknown);
    let refused = match trying.await {
        Ok(came) => return Ok(came),
        Err(Trouble::Failed(error)) => return Err(error),
        Err(Trouble::Refused(refused)) => refused,
    };
    Ok(Came::Left(if !refused.passing() && !unsettled {
        Next::Refuse("refused", refused.said)
    } else if !unknown && row.attempts >= MOST {
        Next::Refuse("unanswered", None)
    } else {
        Next::Postpone {
            seconds: backoff(row.attempts),
            uncounted: false,
        }
    }))
}

pub(crate) fn backoff(attempts: i32) -> f64 {
    (30.0 * 2f64.powi(attempts)).min(1800.0)
}

/// `unknown` is whether eBay may have the listing without anyone here knowing.
async fn attempt<'a>(
    pass: &Pass<'_, '_>,
    claim: &Claim,
    (row, context): (&'a Waiting, &'a Context),
    token: &str,
    work: &'a Work,
    unknown: &mut bool,
) -> Result<Came<'a>, Trouble> {
    let ebay = pass.ebay;
    let unsettled = *unknown && row.attempts < MOST;
    let sent = |offer: String, external: String, publishing| {
        Came::Sent(Sent {
            listing: &row.listing,
            item: &work.item,
            offer,
            external,
            publishing,
            context,
        })
    };
    let offers = draft::offers(ebay, token, &sku(&work.item)).await?;
    let mut live = offers.iter().filter(|offer| offer.published);
    if let Some(offer) = live.next() {
        let only = live.next().is_none() && offer.managed_kind;
        return Ok(match (row.publishing, &offer.listing) {
            (Some(publishing), Some(listing)) if only => {
                sent(offer.offer.clone(), listing.clone(), publishing)
            }
            _ => Came::Left(Next::Refuse("already-listed", None)),
        });
    }
    let kept = offers.iter().find(|offer| offer.managed_kind);
    // Forgetting it, or making another offer, could leave a listing nobody keeps up to date.
    if unsettled && (work.listing.is_err() || kept.is_none()) {
        return Err(Refused::from(draft::UNAVAILABLE).into());
    }
    *unknown = false;
    let listing = match &work.listing {
        Ok(listing) => listing,
        Err(Stopped::Setup) => return Ok(Came::Left(Next::Await)),
        Err(Stopped::Other) => return Ok(Came::Left(Next::Drop)),
    };
    if row.attempts > MOST {
        return Ok(Came::Left(Next::Refuse("unanswered", None)));
    }
    let kept = kept.map(|offer| offer.offer.as_str());
    let offer = draft::save(ebay, token, listing, &row.photos, kept).await?;
    let late = || Instant::now() > pass.at(PUBLISHED);
    // The card may have sold, changed price or been matched since it was read.
    let publishing = pass
        .on(async |handler: &mut Handler<'_>| {
            if late() {
                return Ok(None);
            }
            let now = wanted(pass, handler, claim, &[&row.listing]).await?;
            let same = now.is_some_and(|now| now.works.get(&row.listing) == Some(work));
            if !same || late() {
                return Ok(None);
            }
            let held = [&claim.connection, &row.listing, &claim.lease];
            let started = handler.rows(START, &[held[0], held[1], held[2]]).await?;
            let started = started.first().map(|row| get(row, "publishingAt"));
            Ok(started.transpose()?.map(whole_ms).transpose()?)
        })
        .await;
    let Some(publishing) = usable(publishing)? else {
        if late() {
            return Err(Refused::from(draft::UNAVAILABLE).into());
        }
        // Looking again from the start also settles why it changed.
        return Ok(Came::Left(Next::AGAIN));
    };
    *unknown = true;
    let external = draft::publish(ebay, token, &offer).await?;
    Ok(sent(offer, external, publishing))
}

/// Settles a listing that was not sent, if this pass still holds it.
async fn leave(
    pass: &Pass<'_, '_>,
    claim: &Claim,
    listing: &str,
    next: &Next,
) -> Result<(), Error> {
    let left = pass
        .settle(async |handler: &mut Handler<'_>| Ok(put(handler, claim, listing, next).await?))
        .await;
    settled(left)
}

async fn put(
    handler: &Handler<'_>,
    claim: &Claim,
    listing: &str,
    next: &Next,
) -> Result<(), Error> {
    let (connection, lease) = (&claim.connection, &claim.lease);
    match next {
        Next::Drop => handler.run(DROP, &[connection, &listing, lease]).await,
        Next::Refuse(reason, message) => {
            handler
                .run(REFUSE, &[connection, &listing, lease, reason, message])
                .await
        }
        Next::Postpone { seconds, uncounted } => {
            handler
                .run(POSTPONE, &[connection, &listing, lease, seconds, uncounted])
                .await
        }
        Next::Await => {
            handler
                .run(AWAIT, &[connection, &listing, lease, &SETUP_SECONDS])
                .await
        }
    }?;
    Ok(())
}

async fn postpone_all(pass: &Pass<'_, '_>, claim: &Claim) -> Result<(), Error> {
    let left = pass
        .settle(async |handler: &mut Handler<'_>| {
            let (connection, lease) = (&claim.connection, &claim.lease);
            handler
                .run(POSTPONE_ALL, &[connection, lease, &120.0])
                .await?;
            Ok(())
        })
        .await;
    settled(left)
}

/// Nothing refuses a write that only settles a row.
fn settled(left: Result<(), Stop>) -> Result<(), Error> {
    left.map_err(|stop| match stop {
        Stop::Failed(error) => error,
        Stop::Refused(_) => Error::State,
    })
}

/// Makes the new eBay listings ones Chase Sets keeps up to date and counts the sales of.
/// False while that is not possible, when a later pass finds them on eBay again.
async fn record(pass: &Pass<'_, '_>, claim: &Claim, sent: &[Sent<'_>]) -> Result<bool, Error> {
    let recorded = pass
        .settle(async |handler: &mut Handler<'_>| link(pass, handler, claim, sent).await)
        .await;
    if usable(recorded.map(|done| done.then_some(())))?.is_some() {
        return Ok(true);
    }
    let later = Next::Postpone {
        seconds: 60.0,
        uncounted: true,
    };
    for offer in sent {
        leave(pass, claim, offer.listing, &later).await?;
    }
    Ok(false)
}

async fn link(
    pass: &Pass<'_, '_>,
    handler: &mut Handler<'_>,
    claim: &Claim,
    sent: &[Sent<'_>],
) -> Result<bool, Stop> {
    let (state, check, _) = standing(pass, handler, claim).await?;
    // Also while a check runs, which would otherwise finish on links it has not seen.
    let (Some(scan), Some(head)) = (finished(&state, check.as_deref()), &state.head) else {
        return Ok(false);
    };
    let now = now()?;
    let mut added: Vec<Assignment> = Vec::new();
    for offer in sent {
        let link = Link {
            connection_id: claim.connection.clone(),
            binding_id: state.scope.binding_id.clone(),
            channel_listing_id: channel_listing(&claim.connection, offer.listing),
            listing_id: offer.listing.into(),
            inventory_item_id: offer.item.into(),
            external_listing_id: offer.external.clone(),
            external_offer_id: offer.offer.clone(),
            variation: sha256(&sku(offer.item)),
        };
        let known = scan.assigned.iter().find(|known| {
            known.link.inventory_item_id == offer.item || known.link.listing_id == offer.listing
        });
        let same = known.filter(|known| {
            known.link.external_offer_id == offer.offer && known.link.listing_id == offer.listing
        });
        let already =
            same.is_some_and(|same| same.managed && same.link.connection_id == claim.connection);
        if !already {
            let linked = if known.is_some() && same.is_none() {
                false
            } else {
                match state::record(handler, offer.context, &link, false).await {
                    Ok(()) => true,
                    Err(Stop::Refused(_)) => false,
                    Err(failed) => return Err(failed),
                }
            };
            if !linked {
                let refused = Next::Refuse("already-listed", None);
                put(handler, claim, offer.listing, &refused).await?;
                continue;
            }
            let since = Since {
                counted: offer.publishing,
                sales: offer.publishing,
                sold: 0,
                now,
            };
            sales::start(handler, &claim.account, &link, &since).await?;
            added.push(Assignment {
                link,
                managed: true,
            });
        }
        put(handler, claim, offer.listing, &Next::Drop).await?;
    }
    let Some(first) = sent.first().filter(|_| !added.is_empty()) else {
        return Ok(true);
    };
    let mut offers: Vec<&str> = Vec::new();
    for Assignment { link, .. } in &added {
        if !offers.contains(&link.external_offer_id.as_str()) {
            offers.push(&link.external_offer_id);
        }
    }
    // What the seller last reviewed no longer describes eBay, so an answer to it is refused.
    let proof = serde_json::to_string(&(&scan.proof, &offers)).map_err(|_| Error::State)?;
    let skus: HashMap<&str, String> = added
        .iter()
        .map(|one| {
            (
                one.link.variation.as_str(),
                sku(&one.link.inventory_item_id),
            )
        })
        .collect();
    let skus = serde_json::to_string(&skus).map_err(|_| Error::State)?;
    let kept = scan.assigned.iter();
    let kept = kept.filter(|known| !offers.contains(&known.link.external_offer_id.as_str()));
    let scan = Scan {
        assigned: kept.chain(&added).cloned().collect(),
        proof: sha256(&proof),
        ..scan.clone()
    };
    state::commit(handler, first.context, &state.stream, head.version, &scan).await?;
    handler
        .run(REMEMBER, &[&state.scope.binding_id, &skus])
        .await?;
    Ok(true)
}
