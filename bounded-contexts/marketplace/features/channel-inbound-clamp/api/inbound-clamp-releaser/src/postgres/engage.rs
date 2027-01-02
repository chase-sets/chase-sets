//! Takes the listings of a run off sale while its channel's orders cannot be seen: `engage` for a job, and its parts for
//! a caller with transactions of its own, which gives each one and does them in this order: `unconfirmed` with `Unconfirmed::settle`,
//! `moved` with `follow`, `sale` with `take`, `moved` with `follow` again, and `leaves_any`.
use super::{ENGAGED, FOLLOWED, MARKETPLACE, RECOVERY, execute, get, mark, rows, stopped};
use crate::{Act, DARK, Receipt, Run, last};
use chase_sets_marketplace_inventory_supply_runner::listing::{PAUSED, STREAM, Status};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Error, Handler,
        append::{Attempt, Context, Decided},
        steps::{Fault, Steps},
    },
};
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    time::{Duration, Instant},
};
use tokio_postgres::{Row, types::ToSql};

/// `MARKETPLACE_CHANNEL_INBOUND_CLAMP_PAGE_SIZE`
pub(crate) const PAGE: usize = 250;

// The statements below keep the incumbent's text; the tests compare them with it.
pub(crate) const UNCONFIRMED: &str = "SELECT other.connection_id,other.run_id,other.listing_id,other.observed_stream_version
       FROM marketplace_channel_inbound_clamps AS other
       JOIN event_store_streams AS stream ON stream.stream_id='marketplace.listing-' || other.listing_id
      WHERE other.account_id=$1 AND other.state='pending' AND other.observed_stream_version<stream.current_version
        AND NOT (other.connection_id=$3 AND other.run_id=$4)
        AND other.inventory_item_id IN (
          SELECT payload->>'inventoryItemId' FROM event_store_events
           WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1 AND stream_id = ANY($2::text[])
        )
      ORDER BY other.listing_id,other.connection_id,other.run_id";
pub(crate) const MOVED: &str = "SELECT DISTINCT clamp.listing_id
       FROM marketplace_channel_inbound_clamps AS clamp
       JOIN event_store_streams AS stream ON stream.stream_id='marketplace.listing-' || clamp.listing_id
      WHERE clamp.account_id=$1 AND clamp.state='engaged' AND clamp.paused_stream_version<stream.current_version
        AND clamp.inventory_item_id IN (
          SELECT payload->>'inventoryItemId' FROM event_store_events
           WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1 AND stream_id = ANY($2::text[])
        )
      ORDER BY clamp.listing_id";
pub(crate) const REQUESTED: &str =
    "SELECT DISTINCT stream_id,payload->>'inventoryItemId' AS inventory_item_id
         FROM event_store_events
        WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1
          AND stream_id = ANY($2::text[])";
/// The items' ids are bound as texts.
pub(crate) const CREATED: &str = "SELECT stream_id,payload->>'inventoryItemId' AS inventory_item_id
         FROM event_store_events
        WHERE event_type='marketplace.listing.created' AND payload->>'accountId'=$1
          AND starts_with(stream_id,'marketplace.listing-')
          AND payload->'inventoryItemId' = ANY($2::text[]::jsonb[])";
/// The time is told as a text, as exact as a JavaScript date.
pub(crate) const CURRENT: &str =
    "SELECT listing.listing_id,stream.current_version,date_trunc('milliseconds',stream.updated_at)::text,
                clamp.state AS clamp_state,clamp.observed_stream_version,clamp.paused_stream_version,
                shared.observed_stream_version AS shared_observed_stream_version,
                shared.paused_stream_version AS shared_paused_stream_version,
                elsewhere.paused_stream_version AS elsewhere_paused_stream_version,
                elsewhere.released AS elsewhere_released
           FROM unnest($2::text[]) AS listing (listing_id)
           JOIN event_store_streams AS stream ON stream.stream_id='marketplace.listing-' || listing.listing_id
           LEFT JOIN marketplace_channel_inbound_clamps AS clamp
            ON clamp.account_id=$1 AND clamp.connection_id=$3 AND clamp.run_id=$4
            AND clamp.listing_id=listing.listing_id AND clamp.state IN ('pending','engaged','recovery')
           LEFT JOIN LATERAL (
             SELECT owner.observed_stream_version,owner.paused_stream_version
               FROM marketplace_channel_inbound_clamps AS owner
              WHERE owner.account_id=$1 AND owner.listing_id=listing.listing_id
                AND owner.state='engaged' AND owner.paused_stream_version=stream.current_version
              ORDER BY owner.connection_id,owner.run_id
              LIMIT 1
           ) AS shared ON true
           LEFT JOIN LATERAL (
             SELECT max(COALESCE(other.paused_stream_version,other.observed_stream_version+1)) AS paused_stream_version,
                    (array_agg(other.state='released' ORDER BY COALESCE(other.paused_stream_version,
                      other.observed_stream_version+1) DESC, other.state='released'))[1] AS released
               FROM marketplace_channel_inbound_clamps AS other
              WHERE other.account_id=$1 AND other.listing_id=listing.listing_id
                AND other.state IN ('pending','engaged','released')
                AND NOT (other.connection_id=$3 AND other.run_id=$4)
           ) AS elsewhere ON true
          ORDER BY listing.listing_id";
pub(crate) const PENDING: &str = "INSERT INTO marketplace_channel_inbound_clamps
     (account_id,connection_id,run_id,listing_id,inventory_item_id,state,observed_stream_version,
      paused_stream_version,observed_updated_at,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'pending',$6,NULL,$7::text::timestamptz,now(),now())
     ON CONFLICT (connection_id,run_id,listing_id) DO NOTHING";
/// What the run has on record of a listing.
const OWN: &str = "SELECT state,observed_stream_version,paused_stream_version
       FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4";
pub(crate) const DELETED: &str = "DELETE FROM marketplace_channel_inbound_clamps
      WHERE account_id=$1 AND connection_id=$2 AND run_id=$3 AND listing_id=$4
        AND state='pending' AND observed_stream_version=$5";
pub(crate) const SHARED: &str = "INSERT INTO marketplace_channel_inbound_clamps
     (account_id,connection_id,run_id,listing_id,inventory_item_id,state,observed_stream_version,
      paused_stream_version,observed_updated_at,created_at,updated_at)
     SELECT $1,$2,$3,$4,$5,'engaged',$6,$7,$8::text::timestamptz,now(),now()
      WHERE EXISTS (
        SELECT 1
          FROM marketplace_channel_inbound_clamps AS owner
          JOIN event_store_streams AS stream
            ON stream.stream_id='marketplace.listing-' || owner.listing_id
         WHERE owner.account_id=$1 AND owner.listing_id=$4
           AND owner.observed_stream_version=$6 AND stream.current_version=$7
           AND ((owner.state='engaged' AND owner.paused_stream_version=$7) OR owner.state='released')
      )
     ON CONFLICT (connection_id,run_id,listing_id) DO NOTHING";

/// A pause that another run may have made of a listing of the same items, without having recorded that it did.
#[derive(Debug)]
pub struct Unconfirmed {
    connection: String,
    run: String,
    listing: String,
    observed: i64,
}

/// `ItemListing`: a listing of an item in the run, with what the clamps say of its version.
#[derive(Clone, Debug)]
struct Item {
    listing: String,
    item: String,
    version: i64,
    updated: String,
    own: Option<Own>,
    /// The versions a run that holds it observed it and has it paused at.
    shared: Option<(i64, i64)>,
    /// The newest version at which another run paused it, or may have, and whether every run that did let it go.
    elsewhere: Option<(i64, bool)>,
}

/// What the run has on record of a listing, unless it let it go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Own {
    Pending { observed: i64 },
    Engaged { paused: i64 },
    Recovery,
}

impl Own {
    fn of(state: &str, observed: Option<i64>, paused: Option<i64>) -> Option<Self> {
        match (state, observed, paused) {
            ("pending", Some(observed), None) => Some(Self::Pending { observed }),
            ("engaged", Some(_), Some(paused)) => Some(Self::Engaged { paused }),
            ("recovery", ..) => Some(Self::Recovery),
            _ => None,
        }
    }
}

/// Whether a listing is on sale, from its stream alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Sale {
    On(i64),
    Off(i64),
    /// The runs that paused it have all ended, so this one takes the pause over.
    LetGo(i64),
    Unreadable,
}

/// What is to be done to a listing before the run holds it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Way {
    Pause { version: i64 },
    Resume { observed: i64 },
    Share { observed: i64, paused: i64 },
    Look { paused: i64 },
}

/// A listing the run does not hold yet.
#[derive(Debug)]
pub struct Take {
    item: Item,
    way: Way,
}

/// The listings of a run's items.
#[derive(Debug, Default)]
pub struct Found {
    pub takes: Vec<Take>,
    /// How many the run holds, or can't without a person.
    pub settled: usize,
    /// How many may be on sale, or be put back there by another run.
    pub unsettled: usize,
    /// Whether one of them is with a person.
    pub in_recovery: bool,
    /// The versions at which the others are known to be off sale.
    off: HashMap<String, i64>,
}

impl Found {
    /// `affectedListingCount`
    pub fn affected(&self) -> usize {
        self.takes.len() + self.settled + self.unsettled
    }
}

/// `engage`: takes every listing of the run's items off sale that is on sale, and holds it. Whether the run holds them
/// all now. It begins no further listing after `until` of the pass, and asked again it goes on with the rest.
pub async fn engage(
    steps: &mut Steps<'_>,
    context: &Context,
    run: &Run<'_>,
    listings: &[String],
    until: Duration,
) -> Result<bool, Fault> {
    if !run.takes(listings) {
        return Err(Fault::Failed("invalid-input".into()));
    }
    let (began, left) = (Instant::now(), until.saturating_sub(steps.elapsed()));
    let is_over = move || began.elapsed() >= left;
    let others = steps
        .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
            unconfirmed(handler, run, listings).await
        })
        .await?;
    for other in &others {
        if is_over() {
            break;
        }
        // Whether it was settled is seen when the listings are read.
        let settled = steps
            .on_settling(
                MARKETPLACE,
                MARKETPLACE,
                async |handler: &mut Handler<'_>| other.settle(handler, context, run.account).await,
            )
            .await;
        reached(settled)?;
    }
    follow_moved(steps, run, listings, &is_over).await?;

    let found = steps
        .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
            sale(handler, run, listings, &is_over).await
        })
        .await?;
    let Some(found) = found else {
        return Err(Fault::Failed("listing-membership-incomplete".into()));
    };
    let mut holds_all = !found.in_recovery && found.unsettled == 0;
    for one in &found.takes {
        if is_over() {
            holds_all = false;
            break;
        }
        let held = steps
            .on_settling(
                MARKETPLACE,
                MARKETPLACE,
                async |handler: &mut Handler<'_>| take(handler, context, run, one).await,
            )
            .await;
        holds_all &= reached(held)? == Some(true);
    }

    // An order may have taken units from a listing since it was paused.
    follow_moved(steps, run, listings, &is_over).await?;
    if !holds_all {
        return Ok(false);
    }
    let left_any = steps
        .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
            leaves_any(handler, run, listings, &found, &is_over).await
        })
        .await?;
    Ok(!left_any)
}

/// `followHeldPauses`
async fn follow_moved(
    steps: &mut Steps<'_>,
    run: &Run<'_>,
    listings: &[String],
    is_over: &(dyn Fn() -> bool + Sync),
) -> Result<(), Fault> {
    let found = steps
        .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
            moved(handler, run, listings).await
        })
        .await?;
    for listing in &found {
        if is_over() {
            break;
        }
        let followed = steps
            .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
                follow(handler, run, listing).await
            })
            .await;
        reached(followed)?;
    }
    Ok(())
}

/// None for a listing that could not be decided on, which the run then does not hold.
fn reached<T>(done: Result<T, Error>) -> Result<Option<T>, Fault> {
    match done.map_err(Fault::from) {
        Ok(done) => Ok(Some(done)),
        Err(Fault::Failed(_)) => Ok(None),
        Err(ends) => Err(ends),
    }
}

fn streams(listings: &[String]) -> Vec<String> {
    let stream = |listing: &String| format!("{STREAM}{listing}");
    listings.iter().map(stream).collect()
}

/// `settlePendingElsewhere`, what there is of it.
pub async fn unconfirmed(
    handler: &Handler<'_>,
    run: &Run<'_>,
    listings: &[String],
) -> Result<Vec<Unconfirmed>, Error> {
    let values: [&(dyn ToSql + Sync); 4] =
        [&run.account, &streams(listings), &run.connection, &run.id];
    let found = rows(handler, UNCONFIRMED, &values).await?;
    let one = |row: &Row| {
        Ok(Unconfirmed {
            connection: get(row, 0)?,
            run: get(row, 1)?,
            listing: get(row, 2)?,
            observed: get(row, 3)?,
        })
    };
    found.iter().map(one).collect()
}

impl Unconfirmed {
    /// Its own receipt says whether the pause landed. The stream is past the version that run observed, so nothing is
    /// paused here.
    pub async fn settle(
        &self,
        handler: &mut Handler<'_>,
        context: &Context,
        account: &str,
    ) -> Result<(), Error> {
        let run = Run {
            account,
            connection: &self.connection,
            id: &self.run,
        };
        pause(handler, context, &run, &self.listing, self.observed).await?;
        Ok(())
    }
}

/// `followHeldPauses`, the listings it is about: any run holds them, and they moved.
pub async fn moved(
    handler: &Handler<'_>,
    run: &Run<'_>,
    listings: &[String],
) -> Result<Vec<String>, Error> {
    let found = rows(handler, MOVED, &[&run.account, &streams(listings)]).await?;
    found.iter().map(|row| get(row, 0)).collect()
}

/// `followPause`: every run that holds the pause of a listing holds it at the listing's version.
pub async fn follow(handler: &Handler<'_>, run: &Run<'_>, listing: &str) -> Result<(), Error> {
    let history = handler.target_stream(&format!("{STREAM}{listing}")).await?;
    // Null when the stream can't be read: the listing then stays at the version the run recorded.
    let Some(pause) = run.pause(&history, listing).unwrap_or_default() else {
        return Ok(());
    };
    if let Some(since) = pause.since {
        let values: [&(dyn ToSql + Sync); 4] = [&run.account, &listing, &since, &pause.version];
        execute(handler, FOLLOWED, &values).await?;
    }
    Ok(())
}

/// `readCandidates`: what the run holds of its items, and what it is still to take. None when a listing of the run
/// is not there. After `is_over` says so nothing more is read, and the rest is unsettled.
pub async fn sale(
    handler: &Handler<'_>,
    run: &Run<'_>,
    listings: &[String],
    is_over: &(dyn Fn() -> bool + Sync),
) -> Result<Option<Found>, Error> {
    let Some(items) = items(handler, run, listings).await? else {
        return Ok(None);
    };
    let mut found = Found::default();
    for item in items {
        let way = match (item.own, item.shared) {
            (Some(Own::Recovery), _) => {
                found.in_recovery = true;
                found.settled += 1;
                continue;
            }
            // The pause was seen to stand at this very version when it was recorded.
            (Some(Own::Engaged { paused }), _) if paused == item.version => {
                found.settled += 1;
                continue;
            }
            (Some(Own::Engaged { paused }), _) => Way::Look { paused },
            (Some(Own::Pending { observed }), _) => Way::Resume { observed },
            (None, Some((observed, paused))) => Way::Share { observed, paused },
            (None, None) if is_over() => {
                found.unsettled += 1;
                continue;
            }
            (None, None) => match item.sale(handler, run).await? {
                Sale::On(version) => Way::Pause { version },
                Sale::LetGo(paused) => Way::Share {
                    observed: paused_elsewhere(&item)? - 1,
                    paused,
                },
                Sale::Off(version) => {
                    found.off.insert(item.listing, version);
                    continue;
                }
                Sale::Unreadable => {
                    found.unsettled += 1;
                    continue;
                }
            },
        };
        found.takes.push(Take { item, way });
    }
    Ok(Some(found))
}

fn paused_elsewhere(item: &Item) -> Result<i64, Error> {
    item.elsewhere.map(|(paused, _)| paused).ok_or(Error::State)
}

/// Whether the run holds the listing now. When it does not, the rows and the stream are as they were, but for a
/// record that is with a person now, or that is of no use any more.
pub async fn take(
    handler: &mut Handler<'_>,
    context: &Context,
    run: &Run<'_>,
    take: &Take,
) -> Result<bool, Error> {
    let Take { item, way } = take;
    let id = item.listing.as_str();
    match *way {
        Way::Look { paused } => holds(handler, run, id, paused).await,
        Way::Resume { observed } => pause(handler, context, run, id, observed).await,
        Way::Share { observed, paused } => Ok(holds(handler, run, id, paused).await?
            && share(handler, run, item, observed, paused).await?),
        Way::Pause { version } => {
            let values: [&(dyn ToSql + Sync); 7] = [
                &run.account,
                &run.connection,
                &run.id,
                &id,
                &item.item,
                &version,
                &item.updated,
            ];
            if execute(handler, PENDING, &values).await? == 0 {
                // Another try of the same run has recorded one.
                let values: [&(dyn ToSql + Sync); 4] =
                    [&run.account, &run.connection, &run.id, &id];
                let own = rows(handler, OWN, &values).await?;
                let Some(own) = own.first() else {
                    return Ok(false);
                };
                let (state, observed): (&str, i64) = (get(own, 0)?, get(own, 1)?);
                match (state, get::<Option<i64>>(own, 2)?) {
                    ("pending" | "released", _) if observed == version => {}
                    ("engaged", Some(paused)) => return holds(handler, run, id, paused).await,
                    _ => return Ok(false),
                }
            }
            pause(handler, context, run, id, version).await
        }
    }
}

/// `heldByClamp`
async fn holds(
    handler: &Handler<'_>,
    run: &Run<'_>,
    listing: &str,
    paused: i64,
) -> Result<bool, Error> {
    let history = handler.target_stream(&format!("{STREAM}{listing}")).await?;
    run.holds(&history, listing, paused).map_err(stopped)
}

/// `pausePending`: pauses the listing of a pending record at exactly the version it was observed at, and says whether
/// the run holds it now. A pause that landed before is found by its receipt and made no second time.
async fn pause(
    handler: &mut Handler<'_>,
    context: &Context,
    run: &Run<'_>,
    id: &str,
    observed: i64,
) -> Result<bool, Error> {
    let stream = format!("{STREAM}{id}");
    let paused = observed.checked_add(1).ok_or(Error::State)?;
    let history = handler.target_stream(&stream).await?;
    let attempt = run.attempt(Act::Pause, id, observed);
    let stamped = handler.stamped(&stream, &history, &attempt.prefix).await?;
    match attempt.receipt(&stamped) {
        Receipt::Kept
            if attempt.made(&history, paused)
                && run.holds(&history, id, paused).map_err(stopped)? => {}
        Receipt::Kept | Receipt::Refused => {
            mark(handler, RECOVERY, run, id, observed).await?;
            return Ok(false);
        }
        Receipt::Missing => {
            // One that can't be read is not decided on.
            let Ok(Some(listing)) = run.listing(&history, id) else {
                return Ok(false);
            };
            if last(&history) > observed {
                // It changed first. The next try reads it again, and pauses it at its new version.
                mark(handler, DELETED, run, id, observed).await?;
                return Ok(false);
            }
            if last(&history) != observed || listing.status != Status::Active {
                return Ok(false);
            }
            let attempt = Attempt {
                prefix: attempt.prefix,
                metadata: attempt.metadata,
            };
            let dark = Decided {
                kind: PAUSED,
                payload: json!({ "reason": DARK }),
            };
            handler
                .append_attempt(context, &stream, observed, &attempt, &[dark])
                .await?;
        }
    }
    let values: [&(dyn ToSql + Sync); 6] = [
        &run.account,
        &run.connection,
        &run.id,
        &id,
        &paused,
        &observed,
    ];
    match execute(handler, ENGAGED, &values).await? {
        1 => Ok(true),
        // Nothing would say who paused it.
        _ => Err(Error::State),
    }
}

/// `insertSharedEngagedClamp`: holds a listing that another run paused as well, or takes the pause over.
async fn share(
    handler: &Handler<'_>,
    run: &Run<'_>,
    item: &Item,
    observed: i64,
    paused: i64,
) -> Result<bool, Error> {
    let values: [&(dyn ToSql + Sync); 8] = [
        &run.account,
        &run.connection,
        &run.id,
        &item.listing,
        &item.item,
        &observed,
        &paused,
        &item.updated,
    ];
    if execute(handler, SHARED, &values).await? == 1 {
        return Ok(true);
    }
    let own = rows(handler, OWN, &values[..4]).await?;
    let is_same = |row: &Row| {
        let held: Option<i64> = get(row, 2)?;
        Ok(get::<&str>(row, 0)? == "engaged" && held == Some(paused))
    };
    own.first().map_or(Ok(false), is_same)
}

/// `countUnownedListings`, but for the number: whether any listing of the run's items may be on sale, or be put back
/// there by another run. It reads them again after the pauses: one may have been created or published meanwhile.
pub async fn leaves_any(
    handler: &Handler<'_>,
    run: &Run<'_>,
    listings: &[String],
    found: &Found,
    is_over: &(dyn Fn() -> bool + Sync),
) -> Result<bool, Error> {
    let Some(items) = items(handler, run, listings).await? else {
        return Ok(true);
    };
    for item in items {
        if matches!(item.own, Some(Own::Engaged { paused }) if paused == item.version) {
            continue;
        }
        let is_known = found.off.get(&item.listing) == Some(&item.version);
        if is_known && item.elsewhere.is_none() {
            continue;
        }
        if item.shared.is_some()
            || is_over()
            || !matches!(item.sale(handler, run).await?, Sale::Off(_))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Item {
    /// `readItemSale`
    async fn sale(&self, handler: &Handler<'_>, run: &Run<'_>) -> Result<Sale, Error> {
        let id = self.listing.as_str();
        let history = handler.target_stream(&format!("{STREAM}{id}")).await?;
        Ok(run.sale(&history, id, self.elsewhere))
    }
}

impl Run<'_> {
    /// `readItemSale` over a listing's stream.
    fn sale(
        &self,
        history: &[chase_sets_projection_runner::Fact],
        id: &str,
        elsewhere: Option<(i64, bool)>,
    ) -> Sale {
        // It opens with the listing's own creation, or says nothing of it.
        let is_whole = history.first().is_some_and(|created| {
            created.kind == crate::CREATED && created.payload["listingId"] == id
        });
        let version = last(history);
        match self.listing(history, id) {
            Ok(Some(listing)) if is_whole => match (listing.status, elsewhere) {
                (Status::Active, _) => Sale::On(version),
                (_, None) => Sale::Off(version),
                (_, Some((paused, is_over))) => match self.pause(history, id) {
                    Ok(Some(pause)) if !pause.stands_from(paused) => Sale::Off(version),
                    Ok(Some(_)) if is_over => Sale::LetGo(version),
                    // The run that made the pause puts it back.
                    _ => Sale::Unreadable,
                },
            },
            _ => Sale::Unreadable,
        }
    }
}

/// `readItemListings`: every listing the account ever created for the items of the requested ones. Which there are
/// comes from the creations and their versions from the streams, never from the listings' pages, which may be behind.
async fn items(
    handler: &Handler<'_>,
    run: &Run<'_>,
    listings: &[String],
) -> Result<Option<Vec<Item>>, Error> {
    let requested = rows(handler, REQUESTED, &[&run.account, &streams(listings)]).await?;
    let mut wanted = BTreeSet::new();
    for row in &requested {
        match get::<Option<String>>(row, 1)? {
            Some(item) if !item.is_empty() => wanted.insert(js::stringify(&item.into())),
            _ => return Ok(None),
        };
    }
    if requested.len() != listings.len() {
        return Ok(None);
    }
    let wanted: Vec<String> = wanted.into_iter().collect();
    let created = rows(handler, CREATED, &[&run.account, &wanted]).await?;
    let mut item_of = BTreeMap::new();
    for row in &created {
        let stream: &str = get(row, 0)?;
        let listing = stream.strip_prefix(STREAM).ok_or(Error::State)?;
        item_of.insert(listing.to_owned(), get::<String>(row, 1)?);
    }
    if item_of.len() > crate::LISTINGS_MAX {
        return Err(Error::State);
    }
    let ids: Vec<&String> = item_of.keys().collect();
    let mut items = Vec::with_capacity(ids.len());
    for page in ids.chunks(PAGE) {
        let values: [&(dyn ToSql + Sync); 4] = [&run.account, &page, &run.connection, &run.id];
        let current = rows(handler, CURRENT, &values).await?;
        if current.len() != page.len() {
            return Ok(None);
        }
        for row in &current {
            let listing: String = get(row, 0)?;
            let own = match get::<Option<&str>>(row, 3)? {
                Some(state) => Some(Own::of(state, get(row, 4)?, get(row, 5)?)),
                None => None,
            };
            items.push(Item {
                item: item_of.get(&listing).ok_or(Error::State)?.clone(),
                listing,
                version: get(row, 1)?,
                updated: get(row, 2)?,
                own: own.map(|own| own.ok_or(Error::State)).transpose()?,
                shared: get::<Option<i64>>(row, 6)?.zip(get(row, 7)?),
                elsewhere: get::<Option<i64>>(row, 8)?.zip(get(row, 9)?),
            });
        }
    }
    Ok(Some(items))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{RUN, history, paused};

    #[test]
    fn a_listing_is_off_sale_unless_a_run_can_put_it_back() {
        let dark = paused(DARK);
        let of = |history: &[_], elsewhere| RUN.sale(history, "lst_1", elsewhere);
        assert_eq!(of(&dark[..2], None), Sale::On(2));
        assert_eq!(of(&dark[..2], Some((3, false))), Sale::On(2));
        assert_eq!(of(&dark[..1], None), Sale::Off(1));
        assert_eq!(of(&dark, None), Sale::Off(3));
        assert_eq!(of(&dark, Some((3, true))), Sale::LetGo(3));
        assert_eq!(of(&dark, Some((3, false))), Sale::Unreadable);
        // That pause is over, and the seller's own took its place.
        assert_eq!(of(&paused("seller"), Some((3, false))), Sale::Off(3));
        // One that nobody can read may be on sale.
        assert_eq!(of(&[], None), Sale::Unreadable);
        assert_eq!(of(&dark[1..], None), Sale::Unreadable);
        assert_eq!(RUN.sale(&dark, "lst_2", None), Sale::Unreadable);
        let other = Run {
            account: "acc_2",
            ..RUN
        };
        assert_eq!(other.sale(&dark, "lst_1", None), Sale::Unreadable);
        let strange = history(&[("unheard-of", json!({}))]);
        assert_eq!(of(&strange, None), Sale::Unreadable);
    }

    #[test]
    fn a_record_says_how_far_a_run_is_with_a_listing() {
        let of = Own::of;
        assert_eq!(
            of("pending", Some(2), None),
            Some(Own::Pending { observed: 2 })
        );
        assert_eq!(
            of("engaged", Some(2), Some(3)),
            Some(Own::Engaged { paused: 3 })
        );
        assert_eq!(of("recovery", Some(2), None), Some(Own::Recovery));
        assert_eq!(of("engaged", Some(2), None), None);
        assert_eq!(of("released", Some(2), None), None);
    }
}
