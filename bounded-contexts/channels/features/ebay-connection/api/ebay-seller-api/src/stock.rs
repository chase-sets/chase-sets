//! The graded cards of a seller's listings at eBay that become stock here, one item each with a draft
//! listing (`listingStock` of `ebay-listing-stock/api/runtime.ts`). Asking eBay is the worker's.

use crate::{By, Done, Of, Sellers, Stop, UNAVAILABLE, chosen, closed, token, within};
use chase_sets_api_mounts::Failed;
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal, condition,
    judge::Slab,
    postgres::{judging::listed, origins},
};
use chase_sets_channels_ebay_listing_photos_runner::postgres::slabs::identity;
use chase_sets_channels_ebay_listing_stock_runner::stock::slab_options;
use chase_sets_inventory_api::for_ebay::{Added, Listed, item};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, row::node_row},
};
use serde_json::{Map, Value, json};
use std::{
    collections::HashSet,
    sync::Arc,
    time::{Duration, Instant},
};

/// `maximumStockListings`
const MOST: usize = 25;
/// `shownStockListings`
const SHOWN: usize = 200;
/// `stockListSeconds`
pub const OLD: f64 = 3600.0;
/// `shownTitles`
const TITLES: usize = 20;
/// `addMs`
const ADDING: Duration = Duration::from_secs(20);

pub const RUN: &str = r#"SELECT stage,reason,list,read_at AS "readAt",extract(epoch FROM now()-read_at)::float8 AS "readFor"
     FROM channels_ebay_stock_runs WHERE connection_id=$1 AND account_id=$2"#;
pub const ASK: &str = "INSERT INTO channels_ebay_stock_runs AS run(connection_id,account_id,stage,due_at) VALUES ($1,$2,'reading',now())
     ON CONFLICT(connection_id) DO UPDATE SET account_id=$2,stage='reading',due_at=now(),asked_at=now(),reason=NULL,
       list=NULL,checkpoint=NULL,census_reservation=NULL,read_at=NULL,lease_id=NULL,attempts=0
     WHERE run.stage<>'reading' RETURNING connection_id";
pub const DROP: &str =
    "DELETE FROM channels_ebay_listing_stock WHERE connection_id=$1 AND status='waiting'";
pub const ROWS: &str = r#"SELECT listing_id AS "listingId",listing,catalog_item_id AS "catalogItemId",grade_id AS "gradeId",
       storage_location_id AS "storageLocationId",status,reason,item_id AS "itemId",
       CASE WHEN stock.status='added' THEN coalesce((SELECT max(here.listing_id)
  FROM channels_listing_publication_facts here WHERE here.inventory_item_id=stock.item_id
    AND here.account_id=stock.account_id AND here.listing_status<>'withdrawn' HAVING count(*)=1),stock.draft_id) END AS "draftId",asked_at AS "askedAt"
     FROM channels_ebay_listing_stock stock WHERE connection_id=$1 AND account_id=$2
     ORDER BY asked_at DESC,position,listing_id"#;
pub const PICK: &str = r#"INSERT INTO channels_ebay_listing_stock AS known(connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
       storage_location_id,status,position)
     SELECT $1,pick.listing->>'listingId',$2,pick.listing,pick."catalogItemId",pick."gradeId",$3,'waiting',pick.position
       FROM jsonb_to_recordset($4::jsonb) AS pick(listing jsonb,"catalogItemId" text,"gradeId" text,position integer)
     ON CONFLICT(connection_id,listing_id) DO UPDATE SET account_id=$2,listing=EXCLUDED.listing,
       catalog_item_id=EXCLUDED.catalog_item_id,grade_id=EXCLUDED.grade_id,storage_location_id=$3,status='waiting',
       reason=NULL,asked_at=now(),position=EXCLUDED.position,updated_at=now()
     WHERE known.status<>'added'"#;
pub const SETTLE: &str = "UPDATE channels_ebay_listing_stock SET status=$4,reason=$5,item_id=$6,draft_id=$7,updated_at=now()
     WHERE connection_id=$1 AND account_id=$2 AND listing_id=$3 AND status<>'added'";
/// `requestPhotosWithCards`
pub const NO_PHOTOS: &str = "DELETE FROM channels_ebay_listing_photos WHERE connection_id=$1 AND listing_id IN (SELECT listing_id FROM channels_ebay_listing_stock
    WHERE connection_id=$1 AND account_id=$2 AND status<>'added' AND listing_id=ANY($3::text[]))";
pub const PHOTOS: &str = "INSERT INTO channels_ebay_listing_photos(connection_id,listing_id,account_id,authority,status,due_at)
       SELECT $1,listing_id,$2,$4,'waiting',now() FROM (SELECT listing_id FROM channels_ebay_listing_stock
    WHERE connection_id=$1 AND account_id=$2 AND status<>'added' AND listing_id=ANY($3::text[])) card";

/// What a seller wants (`StockCommand`).
#[derive(Clone, Debug, PartialEq)]
enum Wanted {
    Read,
    /// To go on with listings a confirmation did not get to.
    Finish,
    Add {
        proof: String,
        place: String,
        picks: Vec<Pick>,
        has_photos: bool,
    },
}

/// A listing they confirm, and what it is.
#[derive(Clone, Debug, PartialEq)]
struct Pick {
    key: String,
    card: String,
    grade: String,
}

/// The name of something here, as `/^[a-z][a-z0-9]*_[A-Za-z0-9_-]{1,180}$/u` has it.
fn name(value: &Value) -> Option<String> {
    let value = value.as_str()?;
    let (kind, rest) = value.split_once('_')?;
    let of_kind = |it: u8| it.is_ascii_lowercase() || it.is_ascii_digit();
    let of_rest = |it: u8| it.is_ascii_alphanumeric() || matches!(it, b'_' | b'-');
    let is_name = kind.starts_with(|first: char| first.is_ascii_lowercase())
        && kind.bytes().all(of_kind)
        && (1..=180).contains(&rest.len())
        && rest.bytes().all(of_rest);
    is_name.then(|| value.to_owned())
}

/// `parseStockCommand`
fn wanted(sent: &Value) -> Option<Wanted> {
    if let Some([intent]) = closed(sent, ["intent"]) {
        return match intent.as_str()? {
            "read" => Some(Wanted::Read),
            "finish" => Some(Wanted::Finish),
            _ => None,
        };
    }
    let names = ["intent", "proof", "storageLocationId", "listings"];
    let ([intent, proof, place, listings], photos) = match sent.get("photos") {
        None => (closed(sent, names)?, false),
        Some(photos) => {
            let [a, b, c, d] = names;
            let [intent, proof, place, listings, _] = closed(sent, [a, b, c, d, "photos"])?;
            ([intent, proof, place, listings], photos.as_bool()?)
        }
    };
    let place = place.as_str()?;
    if intent != "add" || !(1..=200).contains(&js::length(place)) {
        return None;
    }
    let listings = listings.as_array()?;
    if !(1..=MOST).contains(&listings.len()) {
        return None;
    }
    let picks = listings.iter().map(|listing| {
        let [key, card, grade] = closed(listing, ["key", "catalogItemId", "gradeId"])?;
        Some(Pick {
            key: token(key)?,
            card: name(card)?,
            grade: name(grade)?,
        })
    });
    let picks: Vec<_> = picks.collect::<Option<_>>()?;
    let once: HashSet<_> = picks.iter().map(|pick| &pick.key).collect();
    (once.len() == picks.len()).then_some(())?;
    Some(Wanted::Add {
        proof: token(proof)?,
        place: place.to_owned(),
        picks,
        has_photos: photos,
    })
}

/// A seller's last list (`StockRun`).
pub(crate) struct Run {
    stage: String,
    reason: Value,
    pub list: Value,
    /// For how many seconds eBay's answer is known.
    read_for: Option<f64>,
}

impl Run {
    /// Too old to add from.
    pub fn is_old(&self) -> bool {
        self.read_for.is_some_and(|seconds| seconds > OLD)
    }

    /// What its seller can choose from.
    fn open(&self) -> Option<&Value> {
        (self.stage == "ready" && !self.is_old()).then_some(&self.list)
    }
}

fn text(row: &Map<String, Value>, name: &str) -> Result<String, Error> {
    let text = row.get(name).and_then(Value::as_str);
    text.map(str::to_owned).ok_or(Error::State)
}

/// `readStockRun`
pub(crate) async fn run(handler: &Handler<'_>, of: &Of) -> Result<Option<Run>, Error> {
    let rows = handler.rows(RUN, &[&of.connection, &of.account]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let mut row = node_row(row)?;
    let mut of_row = |name: &str| row.remove(name).unwrap_or_default();
    Ok(Some(Run {
        reason: of_row("reason"),
        list: of_row("list"),
        read_for: of_row("readFor").as_f64(),
        stage: text(&row, "stage")?,
    }))
}

/// A listing the seller confirmed (`StockRow`).
pub(crate) struct Row {
    pub listing_id: String,
    /// The listing as they saw it.
    pub listing: Value,
    card: String,
    grade: String,
    place: String,
    pub status: String,
    reason: Value,
    item: Value,
    pub draft: Value,
    asked_at: String,
}

/// `readStockRows`: the ones confirmed last come first, in the order the seller saw them.
pub(crate) async fn rows(handler: &Handler<'_>, of: &Of) -> Result<Vec<Row>, Error> {
    let rows = handler.rows(ROWS, &[&of.connection, &of.account]).await?;
    let rows = rows.iter().map(|row| {
        let mut row = node_row(row)?;
        let mut of_row = |name: &str| row.remove(name).unwrap_or_default();
        Ok(Row {
            listing: of_row("listing"),
            reason: of_row("reason"),
            item: of_row("itemId"),
            draft: of_row("draftId"),
            listing_id: text(&row, "listingId")?,
            card: text(&row, "catalogItemId")?,
            grade: text(&row, "gradeId")?,
            place: text(&row, "storageLocationId")?,
            status: text(&row, "status")?,
            asked_at: text(&row, "askedAt")?,
        })
    });
    rows.collect()
}

/// What was known before anything was added.
struct Before {
    census: bool,
    /// The certificates the seller's last check saw for sale.
    listed: Option<HashSet<String>>,
    places: Vec<String>,
}

/// `GET /connections/{id}/listing-stock`
pub async fn shown(of: &Sellers, which: Of) -> Result<Value, Stop> {
    if !of.settings.has_stock {
        return Ok(json!({ "enabled": false }));
    }
    let before = before(of, &which, None, Value::Null).await?;
    view(of, &which, before).await
}

/// `POST /connections/{id}/listing-stock`
pub async fn changed(of: &Sellers, which: Of, by: &By<'_>, sent: &Value) -> Result<Value, Stop> {
    if !of.settings.has_stock {
        return Err(UNAVAILABLE);
    }
    let wanted = wanted(sent).ok_or(Stop::Refused(Refusal::InvalidSelection.as_str()))?;
    let adds = wanted != Wanted::Read;
    let before = before(of, &which, Some(wanted), by.authority()).await?;
    if adds && let Some(listed) = &before.listed {
        add(of, &which, listed, by).await?;
    }
    view(of, &which, before).await
}

async fn before(
    of: &Sellers,
    which: &Of,
    wanted: Option<Wanted>,
    authority: Value,
) -> Result<Before, Stop> {
    let (custody, which) = (Arc::clone(&of.custody), which.clone());
    let takes_photos = of.settings.has_photos;
    within(&of.channels, async move |handler| {
        let standing = match chosen(handler, &custody, &which).await? {
            Ok((_, standing)) => standing,
            Err(why) => return Ok(Err(why)),
        };
        let listed = listed(handler, &standing.scope.binding_id).await?;
        let places = standing.setup.locations.iter();
        let before = Before {
            census: standing.census,
            listed: listed.map(|slabs| certificates(&slabs)),
            places: places.map(|pair| pair.storage.clone()).collect(),
        };
        let run = run(handler, &which).await?;
        let Some(wanted) = wanted else {
            return Ok(Ok(before));
        };
        if !before.census {
            return Ok(Err("read-only"));
        }
        let done = done(
            handler,
            &which,
            &before,
            run,
            wanted,
            authority,
            takes_photos,
        )
        .await?;
        Ok(done.map(|()| before))
    })
    .await
}

fn certificates(slabs: &[Slab]) -> HashSet<String> {
    let certificates = slabs.iter().map(|slab| Some(slab.certificate.as_str()));
    certificates.filter_map(condition::certificate).collect()
}

/// Takes down what a seller wants. Nothing is added to stock yet.
async fn done(
    handler: &Handler<'_>,
    of: &Of,
    before: &Before,
    run: Option<Run>,
    wanted: Wanted,
    authority: Value,
    takes_photos: bool,
) -> Done<()> {
    let Of {
        account,
        connection,
    } = of;
    const GONE: &str = "generation-conflict";
    let invalid = Refusal::InvalidSelection.as_str();
    if wanted == Wanted::Read {
        let asked = handler.rows(ASK, &[connection, account]).await?;
        if !asked.is_empty() {
            handler.run(DROP, &[connection]).await?;
        }
        return Ok(Ok(()));
    }
    let list = run.as_ref().and_then(Run::open);
    let Some(list) = list.filter(|_| before.listed.is_some()) else {
        return Ok(Err(GONE));
    };
    let Wanted::Add {
        proof,
        place,
        picks,
        has_photos,
    } = wanted
    else {
        return Ok(Ok(()));
    };
    if list["proof"] != *proof {
        return Ok(Err(GONE));
    }
    if !before.places.contains(&place) || (has_photos && !takes_photos) {
        return Ok(Err(invalid));
    }
    let choices = list["choices"].as_array().ok_or(Error::State)?;
    let picked = picks.iter().enumerate().map(|(position, pick)| {
        let choice = choices.iter().rfind(|choice| choice["key"] == *pick.key)?;
        let mut grades = choice["grades"].as_array()?.iter();
        grades.find(|grade| grade["optionId"] == *pick.grade)?;
        Some(json!({
            "listing": choice,
            "catalogItemId": pick.card,
            "gradeId": pick.grade,
            "position": position,
        }))
    });
    let Some(picked) = picked.collect::<Option<Vec<_>>>() else {
        return Ok(Err(invalid));
    };
    let named: Option<Vec<_>> = picked
        .iter()
        .map(|pick| pick["listing"]["listingId"].as_str().map(str::to_owned))
        .collect();
    let named = named.ok_or(Error::State)?;
    handler
        .run(PICK, &[connection, account, &place, &Value::Array(picked)])
        .await?;
    if takes_photos {
        handler
            .run(NO_PHOTOS, &[connection, account, &named])
            .await?;
        if has_photos {
            handler
                .run(PHOTOS, &[connection, account, &named, &authority])
                .await?;
        }
    }
    Ok(Ok(()))
}

/// `addWaiting`: each listing stands on its own. Its result is kept at once, and one that fails stays
/// waiting for the next try.
async fn add(of: &Sellers, which: &Of, listed: &HashSet<String>, by: &By<'_>) -> Result<(), Stop> {
    let until = Instant::now() + ADDING;
    let confirmed = confirmed(of, which).await?;
    for row in confirmed.iter().filter(|row| row.status == "waiting") {
        if Instant::now() >= until {
            break;
        }
        if let Err(why) = added(of, which, listed, by, row).await {
            let (connection, listing) = (&which.connection, &row.listing_id);
            tracing::warn!(%why, connection, listing, "A card of an eBay listing was not added to stock.");
        }
    }
    Ok(())
}

async fn confirmed(of: &Sellers, which: &Of) -> Result<Vec<Row>, Stop> {
    let which = which.clone();
    within(&of.channels, async move |handler| {
        rows(handler, &which).await.map(Ok)
    })
    .await
}

async fn added(
    of: &Sellers,
    which: &Of,
    listed: &HashSet<String>,
    by: &By<'_>,
    row: &Row,
) -> Result<(), Failed> {
    let unread = || Failed("a listing that was confirmed could not be read".into());
    let said = |name: &str| row.listing[name].as_str().ok_or_else(unread);
    let number = said("certificate")?;
    let done = if listed.contains(number) {
        let environment = of.custody.ebay.as_ref().ok_or_else(unread)?.environment();
        let source = format!("ebay:{}:{}", environment.as_str(), said("listingId")?);
        let item = item(&which.account, &source);
        let (of_it, listing) = (which.clone(), row.listing_id.clone());
        let noted = within(&of.channels, async move |handler| {
            let card = [&of_it.account, &of_it.connection, &item, &listing];
            Ok(Ok(origins::to_add(handler, card.map(String::as_str)).await?))
        });
        if !noted.await.map_err(kept)? {
            return Err(Failed("its connection has ended".into()));
        }
        let slab = Listed {
            source: &source,
            card: &row.card,
            options: &slab_options(said("companyId")?, &row.grade),
            number,
            place: &row.place,
            dollars: said("priceUsd")?,
            confirmed_at: &row.asked_at,
        };
        of.slabs
            .add(by.caller, by.trace.clone(), by.commits, &slab)
            .await?
    } else {
        Added::Refused("unchecked")
    };
    let (status, reason, item, draft) = match done {
        Added::Added { item, listing } => ("added", None, Some(item), Some(listing)),
        Added::SoldOut { item } => ("refused", Some("sold-out"), Some(item), None),
        Added::Refused(why) => ("refused", Some(why), None, None),
    };
    let (which, listing) = (which.clone(), row.listing_id.clone());
    let settled = within(&of.channels, async move |handler| {
        let of = [&which.connection, &which.account, &listing];
        handler
            .run(
                SETTLE,
                &[of[0], of[1], of[2], &status, &reason, &item, &draft],
            )
            .await?;
        Ok(Ok(()))
    });
    settled.await.map_err(kept)
}

fn kept(stop: Stop) -> Failed {
    match stop {
        Stop::Failed(failed) => failed,
        _ => Failed("what became of a listing was not kept".into()),
    }
}

/// `ListingStockView`
async fn view(of: &Sellers, which: &Of, before: Before) -> Result<Value, Stop> {
    let whose = which.clone();
    let (run, rows) = within(&of.channels, async move |handler| {
        let run = run(handler, &whose).await?;
        Ok(Ok((run, rows(handler, &whose).await?)))
    })
    .await?;
    let list = match run.as_ref().and_then(Run::open) {
        Some(list) => selectable(of, which, list, before.listed.as_ref(), &rows).await?,
        None => Value::Null,
    };
    let needs = match &before.listed {
        _ if !before.census => Some("access"),
        None => Some("check"),
        Some(_) => None,
    };
    let stage = run.as_ref().map(|run| match run.stage.as_str() {
        "ready" if run.is_old() => "expired",
        stage => stage,
    });
    let (waiting, settled): (Vec<_>, Vec<_>) = rows.iter().partition(|row| row.status == "waiting");
    let results = settled.iter().take(SHOWN).map(|row| {
        json!({
            "listingId": row.listing_id,
            "title": row.listing["title"],
            "certificate": row.listing["certificate"],
            "added": row.status == "added",
            "reason": row.reason,
            "itemId": row.item,
            "draftId": row.draft,
        })
    });
    Ok(json!({
        "enabled": true,
        "needs": needs,
        "stage": stage,
        "reason": run.as_ref().map(|run| &run.reason),
        "list": list,
        "storageLocationIds": before.places,
        "photos": of.settings.has_photos,
        "unfinished": waiting.len(),
        "results": results.collect::<Vec<_>>(),
    }))
}

/// The listings that can still be added now, whatever was added or checked since they were read.
async fn selectable(
    of: &Sellers,
    which: &Of,
    list: &Value,
    listed: Option<&HashSet<String>>,
    rows: &[Row],
) -> Result<Value, Stop> {
    let unread = || Stop::Failed(Failed("a seller's list could not be read".into()));
    let choices = list["choices"].as_array().ok_or_else(unread)?;
    let choices = choices.iter().map(|choice| {
        let said = |name: &str| choice[name].as_str();
        Some(Choice {
            listing: said("listingId")?,
            company: said("company")?,
            number: said("certificate")?,
            whole: choice,
        })
    });
    let choices: Vec<_> = choices.collect::<Option<_>>().ok_or_else(unread)?;
    let numbers: Vec<_> = choices.iter().map(|choice| choice.number).collect();
    let known = of.slabs.known(&which.account, &numbers).await;
    let known = known.map_err(Stop::Failed)?;
    let known = known
        .iter()
        .map(|slab| identity(&slab.company, &slab.number));
    let mut told = sorted(&choices, &known.collect(), listed, rows);
    let before = list["skipped"].as_array().ok_or_else(unread)?;
    told.skipped.extend(before.iter().cloned());
    Ok(json!({
        "proof": list["proof"],
        "total": told.open.len(),
        "choices": told.open.iter().take(SHOWN).collect::<Vec<_>>(),
        "skipped": told.skipped,
    }))
}

struct Choice<'a> {
    listing: &'a str,
    company: &'a str,
    number: &'a str,
    whole: &'a Value,
}

struct Sorted<'a> {
    open: Vec<&'a Value>,
    skipped: Vec<Value>,
}

fn sorted<'a>(
    choices: &[Choice<'a>],
    known: &HashSet<(String, Option<String>)>,
    listed: Option<&HashSet<String>>,
    rows: &[Row],
) -> Sorted<'a> {
    let taken = rows.iter().filter(|row| row.status != "refused");
    let taken: HashSet<_> = taken.map(|row| row.listing_id.as_str()).collect();
    let (mut open, mut in_stock, mut unchecked) = (Vec::new(), Vec::new(), Vec::new());
    for choice in choices {
        if taken.contains(choice.listing) {
            continue;
        }
        if known.contains(&identity(choice.company, choice.number)) {
            in_stock.push(choice.whole);
        } else if listed.is_some_and(|listed| listed.contains(choice.number)) {
            open.push(choice.whole);
        } else {
            unchecked.push(choice.whole);
        }
    }
    let skipped = [("in-inventory", in_stock), ("unchecked", unchecked)];
    let skipped = skipped.iter().filter(|(_, left)| !left.is_empty());
    let skipped = skipped.map(|(reason, left)| {
        let titles = left.iter().filter_map(|choice| choice["title"].as_str());
        let titles = titles.filter(|title| !title.is_empty()).take(TITLES);
        json!({ "reason": reason, "count": left.len(), "titles": titles.collect::<Vec<_>>() })
    });
    Sorted {
        skipped: skipped.collect(),
        open,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seller_asks_for_a_list_or_confirms_some_of_it() {
        let (a, b) = ("a".repeat(64), "0".repeat(64));
        let pick =
            |key: &str| json!({ "key": key, "catalogItemId": "cat_1", "gradeId": "chc_a-b_C" });
        let good = json!({
            "intent": "add", "proof": a, "storageLocationId": "s", "listings": [pick(&b), pick(&a)],
        });
        assert_eq!(wanted(&json!({ "intent": "read" })), Some(Wanted::Read));
        assert_eq!(wanted(&json!({ "intent": "finish" })), Some(Wanted::Finish));
        let picked = |key: &str| Pick {
            key: key.to_owned(),
            card: "cat_1".into(),
            grade: "chc_a-b_C".into(),
        };
        let whole = |has_photos| {
            Some(Wanted::Add {
                proof: a.clone(),
                place: "s".into(),
                picks: vec![picked(&b), picked(&a)],
                has_photos,
            })
        };
        assert_eq!(wanted(&good), whole(false));
        let with = |member: &str, value: Value| {
            let mut sent = good.clone();
            sent[member] = value;
            sent
        };
        assert_eq!(wanted(&with("photos", json!(true))), whole(true));
        assert_eq!(wanted(&with("photos", json!(false))), whole(false));
        let all: Vec<_> = (0..=MOST).map(|it| pick(&format!("{it:064x}"))).collect();
        assert!(wanted(&with("listings", json!(all[..MOST]))).is_some());
        // A character outside the basic plane counts twice.
        let long = "\u{1f0cf}".repeat(100);
        assert!(wanted(&with("storageLocationId", json!(long))).is_some());
        let odd = |member: &str, value: &str| {
            let mut one = pick(&a);
            one[member] = value.into();
            json!([one])
        };
        for (member, value) in [
            ("intent", json!("read")),
            ("intent", json!(1)),
            ("proof", json!("A".repeat(64))),
            ("photos", json!(null)),
            ("photos", json!("true")),
            ("storageLocationId", json!("")),
            ("storageLocationId", json!(format!("{long}a"))),
            ("listings", json!([])),
            ("listings", json!([pick(&a), pick(&a)])),
            ("listings", json!(all)),
            ("listings", odd("more", "1")),
            ("listings", odd("catalogItemId", "cat")),
            ("listings", odd("catalogItemId", "cat_")),
            ("listings", odd("catalogItemId", "1cat_1")),
            ("listings", odd("gradeId", "chc_\u{e9}")),
            (
                "listings",
                odd("gradeId", &format!("c_{}", "a".repeat(181))),
            ),
            ("more", json!(1)),
        ] {
            let sent = with(member, value);
            assert_eq!(wanted(&sent), None, "{sent}");
        }
        for sent in [json!({ "intent": "add" }), json!(["read"]), Value::Null] {
            assert_eq!(wanted(&sent), None, "{sent}");
        }
    }

    fn row(listing: &str, status: &str) -> Row {
        Row {
            listing_id: listing.into(),
            listing: Value::Null,
            card: String::new(),
            grade: String::new(),
            place: String::new(),
            status: status.into(),
            reason: Value::Null,
            item: Value::Null,
            draft: Value::Null,
            asked_at: String::new(),
        }
    }

    #[test]
    fn what_was_added_or_is_in_stock_is_offered_no_more() {
        let titles: Vec<_> = (0..25)
            .map(|n| json!({ "title": format!("t{n}") }))
            .collect();
        let nameless = json!({ "title": null });
        let choice = |listing, number, whole| Choice {
            listing,
            company: " psa",
            number,
            whole,
        };
        let mut choices = vec![
            choice("added", "1", &titles[0]),
            choice("waiting", "1", &titles[0]),
            choice("refused", "1", &titles[1]),
            choice("known", "2", &titles[2]),
            choice("nameless", "3", &nameless),
        ];
        choices.extend(titles.iter().map(|whole| choice("unseen", "3", whole)));
        let known = HashSet::from([identity("PSA", "#2")]);
        let listed = HashSet::from(["1".to_owned(), "2".to_owned()]);
        let rows = [
            row("added", "added"),
            row("waiting", "waiting"),
            row("refused", "refused"),
        ];
        let told = sorted(&choices, &known, Some(&listed), &rows);
        assert_eq!(told.open, [&titles[1]]);
        let first: Vec<_> = (0..TITLES).map(|n| format!("t{n}")).collect();
        assert_eq!(
            told.skipped,
            [
                json!({ "reason": "in-inventory", "count": 1, "titles": ["t2"] }),
                json!({ "reason": "unchecked", "count": 26, "titles": first }),
            ]
        );
        // Without a check nothing can be added.
        assert!(sorted(&choices, &known, None, &rows).open.is_empty());
    }

    #[test]
    fn a_list_is_open_for_an_hour() {
        let run = |stage: &str, read_for| Run {
            stage: stage.into(),
            reason: Value::Null,
            list: json!({}),
            read_for,
        };
        assert!(run("ready", Some(OLD)).open().is_some());
        assert!(run("ready", Some(OLD + 0.1)).open().is_none());
        assert!(run("failed", Some(1.0)).open().is_none());
        assert!(!run("reading", None).is_old());
    }
}
