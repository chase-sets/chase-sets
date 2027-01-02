//! The photos of a seller's listings at eBay in their drafts here (`listingPhotos` of
//! `ebay-listing-photos/api/runtime.ts`): what came of each card, asking for them, and the seller's
//! word on the two sides. Bringing them from eBay is the worker's.

use crate::{
    By, INVALID, MARKETPLACE, Of, Sellers, Stop, UNAVAILABLE, chosen, closed, inside, stock, within,
};
use chase_sets_api_mounts::{Failed, Query};
use chase_sets_channels_ebay_listing_check_runner::Refusal;
use chase_sets_channels_ebay_listing_photos_runner::postgres::slabs;
use chase_sets_event_store::{Append, Context, Expected, NewEvent, StoreError, append};
use chase_sets_marketplace_listing_photos::{
    postgres::{draft, drafts, stream},
    sides::{Word, confirm, told},
};
use chase_sets_projection_runner::postgres::{Error, Handler, row::node_row};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

/// `maximumPhotoCards`: at once, and on one page.
const CARDS: usize = 25;
/// How often the sides of a draft are decided anew when it changed meanwhile
/// (`decidedAgainOnConflict`).
const TRIES: u32 = 5;

pub const ROWS: &str = r#"SELECT listing_id AS "listingId",draft_id AS "draftId",status,reason,brought,missed,left_out AS "leftOut"
     FROM channels_ebay_listing_photos WHERE connection_id=$1 AND account_id=$2 AND listing_id=ANY($3::text[])"#;
pub const ASK: &str = r#"WITH matched AS (SELECT "listingId" AS listing_id,"draftId" AS draft_id
       FROM jsonb_to_recordset($5::jsonb) AS slab("listingId" text,"draftId" text) WHERE "listingId"=ANY($3::text[])),
     wanted AS (SELECT listing_id,draft_id FROM matched
       UNION ALL SELECT listing_id,NULL FROM channels_ebay_listing_stock
         WHERE connection_id=$1 AND account_id=$2 AND status='added' AND listing_id=ANY($3::text[])
           AND listing_id NOT IN (SELECT listing_id FROM matched)),
     asked AS (INSERT INTO channels_ebay_listing_photos AS photos(connection_id,listing_id,account_id,authority,status,due_at,draft_id)
       SELECT $1,listing_id,$2,$4,'waiting',now(),draft_id FROM wanted
       ON CONFLICT(connection_id,listing_id) DO UPDATE SET account_id=EXCLUDED.account_id,authority=EXCLUDED.authority,status='waiting',reason=NULL,missed='[]',
  left_out=0,asked_at=now(),due_at=now(),lease_id=NULL,attempts=0,draft_id=EXCLUDED.draft_id
         WHERE photos.status<>'waiting' OR photos.draft_id IS DISTINCT FROM EXCLUDED.draft_id)
     SELECT count(*)::integer AS known FROM wanted"#;

/// What a seller wants (`PhotoCommand`).
#[derive(Clone, Debug, PartialEq)]
enum Wanted {
    Bring(Vec<String>),
    Confirm(Vec<Sides>),
}

/// Which photos of a card show its front and its back.
#[derive(Clone, Debug, PartialEq)]
struct Sides {
    listing: String,
    front: String,
    back: String,
}

/// `/^[A-Za-z0-9_-]{1,120}$/u`
fn name(value: &Value) -> Option<String> {
    let value = value.as_str()?;
    let is_one = |it: u8| it.is_ascii_alphanumeric() || matches!(it, b'_' | b'-');
    let is_name = (1..=120).contains(&value.len()) && value.bytes().all(is_one);
    is_name.then(|| value.to_owned())
}

/// `several`
fn several(entries: &Value) -> Option<&[Value]> {
    let entries = entries.as_array()?;
    (1..=CARDS).contains(&entries.len()).then_some(entries)
}

/// `parsePhotoCommand`
fn wanted(sent: &Value) -> Option<Wanted> {
    let is_once =
        |listings: &[&String]| listings.iter().collect::<HashSet<_>>().len() == listings.len();
    match sent.get("intent")?.as_str()? {
        "bring" => {
            let [_, listings] = closed(sent, ["intent", "listingIds"])?;
            let listings = several(listings)?.iter().map(name);
            let listings: Vec<_> = listings.collect::<Option<_>>()?;
            let named: Vec<_> = listings.iter().collect();
            is_once(&named).then_some(Wanted::Bring(listings))
        }
        "confirm" => {
            let [_, cards] = closed(sent, ["intent", "cards"])?;
            let cards = several(cards)?.iter().map(|card| {
                let [listing, front, back] = closed(card, ["listingId", "front", "back"])?;
                let sides = Sides {
                    listing: name(listing)?,
                    front: name(front)?,
                    back: name(back)?,
                };
                (sides.front != sides.back).then_some(sides)
            });
            let cards: Vec<_> = cards.collect::<Option<_>>()?;
            let named: Vec<_> = cards.iter().map(|card| &card.listing).collect();
            is_once(&named).then_some(Wanted::Confirm(cards))
        }
        _ => None,
    }
}

/// The page that is asked for: one number of at most four digits, and nothing else.
fn page(query: &Query) -> Option<usize> {
    let is_alone = !query.has_nameless()
        && query.names().all(|name| name == "page")
        && query.all("page").count() <= 1;
    let page = query.get("page").unwrap_or("1");
    let is_page = (1..=4).contains(&page.len())
        && !page.starts_with('0')
        && page.bytes().all(|it| it.is_ascii_digit());
    (is_alone && is_page).then(|| page.parse().ok())?
}

/// A card of a listing at eBay whose draft is known (`SlabDraft`).
struct Card {
    listing: String,
    title: Value,
    certificate: Value,
    draft: String,
    /// It was found in a list too old to ask for photos from.
    is_old: bool,
    /// The draft was found by the slab, and is not the one the list gave its card.
    is_matched: bool,
}

/// `matchedCards`: those whose draft was found by their slab, and what the list itself added.
struct Matched {
    cards: Vec<Card>,
    rows: Vec<stock::Row>,
}

async fn matched(handler: &Handler<'_>, of: &Of) -> Result<Matched, Error> {
    let run = stock::run(handler, of).await?;
    let rows = stock::rows(handler, of).await?;
    let found = slabs::read(handler, (&of.account, &of.connection)).await?;
    let is_old = run.as_ref().is_some_and(stock::Run::is_old);
    let cards = found.into_iter().map(|slab| Card {
        listing: slab.listing_id,
        title: slab.title,
        certificate: slab.certificate.into(),
        draft: slab.draft_id,
        // A card the list added before is known from the day it was added.
        is_old: is_old && !slab.again,
        is_matched: true,
    });
    Ok(Matched {
        cards: cards.collect(),
        rows,
    })
}

/// `addedCards`: cards added one at a time first, then those from the list.
async fn added(of: &Sellers, which: &Of) -> Result<Vec<Card>, Stop> {
    let which = which.clone();
    let matched = within(&of.channels, async move |handler| {
        matched(handler, &which).await.map(Ok)
    });
    let Matched { mut cards, rows } = matched.await?;
    let shown: HashSet<_> = cards.iter().map(|card| card.listing.clone()).collect();
    let rows = rows.into_iter();
    let rows = rows.filter(|row| row.status == "added" && !shown.contains(&row.listing_id));
    cards.extend(rows.filter_map(|mut row| {
        let draft = row.draft.as_str().filter(|draft| !draft.is_empty())?;
        Some(Card {
            draft: draft.to_owned(),
            listing: row.listing_id,
            title: row.listing["title"].take(),
            certificate: row.listing["certificate"].take(),
            is_old: false,
            is_matched: false,
        })
    }));
    Ok(cards)
}

/// `GET /connections/{id}/listing-photos`
pub async fn shown(of: &Sellers, which: Of, query: &Query) -> Result<Value, Stop> {
    let page = page(query).ok_or(INVALID)?;
    if !of.settings.has_photos {
        return Ok(json!({ "enabled": false }));
    }
    view(of, &which, page, Vec::new()).await
}

/// `POST /connections/{id}/listing-photos`
pub async fn changed(of: &Sellers, which: Of, by: &By<'_>, sent: &Value) -> Result<Value, Stop> {
    if !of.settings.has_photos {
        return Err(UNAVAILABLE);
    }
    let invalid = || Stop::Refused(Refusal::InvalidSelection.as_str());
    let mut unsaved = Vec::new();
    match wanted(sent).ok_or_else(invalid)? {
        Wanted::Bring(listings) => bring(of, &which, listings, by.authority()).await?,
        Wanted::Confirm(cards) => {
            let added = added(of, &which).await?;
            let added = added.iter().map(|card| (&card.listing, &card.draft));
            let added: HashMap<_, _> = added.collect();
            let cards = cards.iter();
            let cards = cards.map(|sides| Some((sides, *added.get(&sides.listing)?)));
            let cards: Option<Vec<_>> = cards.collect();
            for (sides, draft) in cards.ok_or_else(invalid)? {
                if !confirmed(of, &which.account, by, draft, sides).await? {
                    unsaved.push(sides.listing.clone());
                }
            }
        }
    }
    view(of, &which, 1, unsaved).await
}

/// Asks for the photos of cards that are in stock already.
async fn bring(
    of: &Sellers,
    which: &Of,
    listings: Vec<String>,
    authority: Value,
) -> Result<(), Stop> {
    let (custody, which) = (Arc::clone(&of.custody), which.clone());
    within(&of.channels, async move |handler| {
        let standing = match chosen(handler, &custody, &which).await? {
            Ok((_, standing)) => standing,
            Err(why) => return Ok(Err(why)),
        };
        if !standing.census {
            return Ok(Err("read-only"));
        }
        let Matched { cards, .. } = matched(handler, &which).await?;
        let cards = cards.iter().filter(|card| !card.is_old);
        let cards = cards.map(|card| json!({ "listingId": card.listing, "draftId": card.draft }));
        let cards = Value::Array(cards.collect());
        let Of {
            account,
            connection,
        } = &which;
        let known = handler
            .rows(ASK, &[connection, account, &listings, &authority, &cards])
            .await?;
        let known = known.first().and_then(|row| row.try_get::<_, i32>(0).ok());
        let is_whole = known.ok_or(Error::State)? as usize == listings.len();
        Ok(match is_whole {
            true => Ok(()),
            false => Err(Refusal::InvalidSelection.as_str()),
        })
    })
    .await
}

/// `confirmDraftPhotos`: whether the seller's word on a draft's photos stands now.
async fn confirmed(
    of: &Sellers,
    account: &str,
    by: &By<'_>,
    listing: &str,
    sides: &Sides,
) -> Result<bool, Stop> {
    let context = Context {
        tenant_id: by.caller.tenant_id.clone(),
        performed_by_user_id: by.caller.user_id.clone(),
        for_account_id: account.to_owned(),
        trace: by.trace.clone(),
    };
    let mut tries = 1;
    loop {
        let (name, whose) = (listing.to_owned(), account.to_owned());
        let found = inside(&of.marketplace, MARKETPLACE, async move |handler| {
            draft(handler, &name, &whose).await.map(Ok)
        });
        let Some(found) = found.await? else {
            return Ok(false);
        };
        let Word::Confirmed(events) = confirm(&found, &sides.front, &sides.back) else {
            return Ok(false);
        };
        if events.is_empty() {
            return Ok(true);
        }
        let events = events.into_iter().map(|(kind, payload)| NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        });
        let events: Vec<_> = events.collect();
        let stream = stream(listing);
        let appending = Append {
            stream: &stream,
            expected: Expected::Version(found.version),
            context: &context,
            events: &events,
        };
        let session = of.marketplace.session().await;
        let mut session = session.map_err(|why| Stop::Failed(Failed::from(why)))?;
        match append(&mut session, appending).await {
            Ok(stored) => {
                by.commits.record(MARKETPLACE, &stored);
                return Ok(true);
            }
            Err(StoreError::Conflict) if tries < TRIES => tries += 1,
            Err(why) => return Err(Stop::Failed(Failed::from(why))),
        }
    }
}

/// What came of each card's photos, by its listing at eBay (`readPhotoRows`).
async fn rows(
    handler: &Handler<'_>,
    of: &Of,
    listings: &[String],
) -> Result<HashMap<String, Map<String, Value>>, Error> {
    let rows = handler
        .rows(ROWS, &[&of.connection, &of.account, &listings])
        .await?;
    let rows = rows.iter().map(|row| {
        let row = node_row(row)?;
        let listing = row["listingId"].as_str().ok_or(Error::State)?;
        Ok((listing.to_owned(), row))
    });
    rows.collect()
}

/// `ListingPhotosView`
async fn view(
    of: &Sellers,
    which: &Of,
    wanted: usize,
    unsaved: Vec<String>,
) -> Result<Value, Stop> {
    let added = added(of, which).await?;
    let pages = added.len().div_ceil(CARDS).max(1);
    let page = wanted.clamp(1, pages);
    let shown = added.iter().skip((page - 1) * CARDS).take(CARDS);
    let shown: Vec<_> = shown.collect();
    let (whose, listings) = (which.clone(), shown.iter());
    let listings: Vec<_> = listings.map(|card| card.listing.clone()).collect();
    let rows = within(&of.channels, async move |handler| {
        rows(handler, &whose, &listings).await.map(Ok)
    });
    let rows = rows.await?;
    let (base, whose) = (of.photos.clone(), which.account.clone());
    let names: Vec<_> = shown.iter().map(|card| card.draft.clone()).collect();
    let found = inside(&of.marketplace, MARKETPLACE, async move |handler| {
        let names: Vec<_> = names.iter().map(String::as_str).collect();
        let (limits, found) = drafts(handler, &whose, &names).await?;
        let found = found.iter().map(|(name, draft)| {
            let told = told(base.as_ref(), name, draft, &limits);
            Ok((name.clone(), told.map_err(|_| Error::State)?))
        });
        found.collect::<Result<HashMap<_, _>, Error>>().map(Ok)
    });
    let found = found.await?;
    let cards = shown.iter().map(|card| {
        // What was asked for another draft of the same card says nothing about this one.
        let draft = match card.is_matched {
            true => card.draft.as_str().into(),
            false => Value::Null,
        };
        let row = rows.get(&card.listing);
        let row = row.filter(|row| row["draftId"] == draft);
        let said = |name: &str, none: Value| row.map_or(none, |row| row[name].clone());
        json!({
            "listingId": card.listing,
            "title": card.title,
            "certificate": card.certificate,
            "draftId": card.draft,
            "listOld": card.is_old,
            "status": said("status", "none".into()),
            "reason": said("reason", Value::Null),
            "missed": said("missed", json!([])),
            "leftOut": said("leftOut", 0.into()),
            "draft": found.get(&card.draft),
        })
    });
    Ok(json!({
        "enabled": true,
        "cards": cards.collect::<Vec<_>>(),
        "total": added.len(),
        "page": page,
        "pages": pages,
        "unsaved": unsaved,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seller_asks_for_photos_or_says_which_side_they_show() {
        let side = |listing: &str, front: &str, back: &str| json!({ "listingId": listing, "front": front, "back": back });
        let bring = |listings: Value| json!({ "intent": "bring", "listingIds": listings });
        let confirm = |cards: Value| json!({ "intent": "confirm", "cards": cards });
        let long = "a".repeat(120);
        assert_eq!(
            wanted(&bring(json!(["1", long]))),
            Some(Wanted::Bring(vec!["1".into(), long.clone()]))
        );
        assert_eq!(
            wanted(&confirm(json!([side("1", "a-B", "a_B")]))),
            Some(Wanted::Confirm(vec![Sides {
                listing: "1".into(),
                front: "a-B".into(),
                back: "a_B".into(),
            }]))
        );
        let all: Vec<_> = (0..=CARDS).map(|it| it.to_string()).collect();
        assert!(wanted(&bring(json!(all[1..]))).is_some());
        let mut more = side("1", "a", "b");
        more["more"] = 1.into();
        for sent in [
            bring(json!([])),
            bring(json!(all)),
            bring(json!(["1", "1"])),
            bring(json!([1])),
            bring(json!([""])),
            bring(json!(["a b"])),
            bring(json!(["\u{e9}"])),
            bring(json!([format!("{long}a")])),
            bring(json!("1")),
            confirm(json!([])),
            confirm(json!([side("1", "a", "a")])),
            confirm(json!([side("1", "a", "b"), side("1", "c", "d")])),
            confirm(json!([side("1", "", "b")])),
            confirm(json!([more])),
            confirm(json!(["1"])),
            json!({ "intent": "bring", "listingIds": ["1"], "cards": [] }),
            json!({ "intent": "bring", "cards": [side("1", "a", "b")] }),
            json!({ "intent": "take", "listingIds": ["1"] }),
            json!({ "listingIds": ["1"] }),
            json!(["bring"]),
            Value::Null,
        ] {
            assert_eq!(wanted(&sent), None, "{sent}");
        }
    }

    #[test]
    fn a_page_is_named_by_itself() {
        for (query, expected) in [
            (None, Some(1)),
            (Some("page=1"), Some(1)),
            (Some("page=%32"), Some(2)),
            (Some("page=9999"), Some(9999)),
            (Some("page=10000"), None),
            (Some("page=0"), None),
            (Some("page=01"), None),
            (Some("page=+1"), None),
            (Some("page=1.5"), None),
            (Some("page="), None),
            (Some("page"), None),
            (Some("page=1&page=1"), None),
            (Some("page=1&more=1"), None),
            (Some("more"), None),
            (Some("=1"), None),
        ] {
            assert_eq!(page(&Query::parse(query)), expected, "{query:?}");
        }
    }
}
