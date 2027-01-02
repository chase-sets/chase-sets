//! What a seller lists here and eBay does not have yet, and which of it they want there (`newListings` of
//! `ebay-publication/api/new-listings.ts`). Listing it at eBay is the worker's.

use crate::{Done, Of, Sellers, Stop, chosen, closed, within};
use chase_sets_api_mounts::{Caller, Failed};
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal,
    judge::{self, Facts, LEAST, New, Problem, Slab, Stopped, judge},
    postgres::{
        self as checks,
        judging::{Need, facts, ground},
        state::{head, scans},
    },
};
use chase_sets_event_store::{Type, room};
use chase_sets_marketplace_listing_photos::elsewhere;
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

/// `shownItems`: of each group, and how many a seller can name at once.
const SHOWN: usize = 100;
/// What a listing may take in memory while it is judged, its facts included. An estimate.
const EACH: usize = 4 * 1024;

pub const ASKED: &str = r#"SELECT listing_id AS "listingId",due_at IS NOT NULL AS waiting,reason,message FROM channels_ebay_new_listings
     WHERE connection_id=$1 AND account_id=$2 ORDER BY requested_at,listing_id"#;
pub const ASK: &str = r#"INSERT INTO channels_ebay_new_listings AS queued(connection_id,listing_id,account_id,photos,context,due_at)
     SELECT $1,wanted."listingId",$2,wanted.photos,$4,now()
       FROM jsonb_to_recordset($3::jsonb) AS wanted("listingId" text,photos jsonb)
     ON CONFLICT(connection_id,listing_id) DO UPDATE SET photos=EXCLUDED.photos,context=EXCLUDED.context,
       requested_at=now(),due_at=now(),attempts=0,lease_id=NULL,reason=NULL,message=NULL
     WHERE queued.account_id=EXCLUDED.account_id AND queued.due_at IS NULL"#;
pub const WITHOUT: &str = "SELECT count(*)::integer AS count FROM channels_listing_publication_facts listing
     JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id AND item.account_id=listing.account_id
     LEFT JOIN channels_connection_publication_settings settings ON settings.connection_id=$2
     WHERE listing.account_id=$1 AND listing.listing_status='active' AND listing.price_currency_code='USD'
       AND CASE WHEN listing.channel_prices IS NULL
         THEN listing.price_amount::numeric*(100+coalesce(settings.price_increase_percent,0))
         ELSE (listing.channel_prices->>'ebay')::numeric*100 END>=$5::bigint
       AND (listing.graded_card IS NOT NULL OR jsonb_array_length(listing.selected_options)>0)
       AND item.total_quantity>(SELECT COALESCE(SUM(hold.quantity),0) FROM channels_inventory_hold_facts hold
         WHERE hold.item_id=item.item_id AND hold.status='active')
       AND NOT listing.listing_id=ANY($3::text[]) AND NOT listing.inventory_item_id=ANY($4::text[])";

/// Which listings a seller wants on eBay (`Wanted`).
#[derive(Debug, PartialEq)]
enum Wanted {
    /// All that can be sent and were not asked for yet.
    Ready,
    /// All that eBay refused and that can be sent again.
    Refused,
    These(HashSet<String>),
}

/// `parseWanted`
fn wanted(sent: &Value) -> Option<Wanted> {
    let [listings] = closed(sent, ["listings"])?;
    match listings {
        Value::String(all) if all == "ready" => Some(Wanted::Ready),
        Value::String(all) if all == "refused" => Some(Wanted::Refused),
        Value::Array(named) if (1..=SHOWN).contains(&named.len()) => {
            let named = named.iter().map(|id| {
                let id = id.as_str()?;
                (1..=128).contains(&js::length(id)).then(|| id.to_owned())
            });
            named.collect::<Option<_>>().map(Wanted::These)
        }
        _ => None,
    }
}

/// What a seller wants, and how the worker's events name who asked.
struct Asking {
    wanted: Wanted,
    context: Value,
}

/// A listing's photos, by its id.
type Photos = HashMap<String, Vec<String>>;

/// `GET /connections/{id}/new-listings`
pub async fn shown(of: &Sellers, which: Of) -> Result<Value, Stop> {
    listings(of, which, None).await
}

/// `POST /connections/{id}/new-listings`
pub async fn changed(
    of: &Sellers,
    which: Of,
    caller: &Caller,
    sent: &Value,
) -> Result<Value, Stop> {
    let wanted = wanted(sent).ok_or(Stop::Refused(Refusal::InvalidSelection.as_str()))?;
    let context = json!({
        "tenantId": caller.tenant_id,
        "audit": { "performedByUserId": caller.user_id, "forAccountId": caller.account_id },
    });
    listings(of, which, Some(Asking { wanted, context })).await
}

/// `readSellerListingPhotos`, before Channels' database is asked for anything.
async fn photos(of: &Sellers, account: &str) -> Result<Photos, Stop> {
    let Some(base) = of.photos.as_ref().filter(|base| base.is_public()) else {
        return Ok(Photos::new());
    };
    let failed = |why| Stop::Failed(Failed::from(why));
    let mut session = of.marketplace.session().await.map_err(failed)?;
    let params = [
        (&account as _, Type::TEXT),
        (&elsewhere::LISTINGS as _, Type::INT8),
    ];
    let made = session.query_into(elsewhere::LISTED, &params, |rows| {
        let photos = rows.into_iter().map(|row| {
            let (id, evidence): (String, Value) = (row.try_get(0).ok()?, row.try_get(1).ok()?);
            let photos = elsewhere::photos(base, &id, &evidence);
            Some((id, photos))
        });
        photos.collect::<Option<Vec<_>>>()
    });
    let photos = made.await.map_err(failed)?;
    let photos = photos.ok_or_else(|| Failed("a listing's photos could not be read".into()))?;
    let has_some = |(_, photos): &(_, Vec<_>)| !photos.is_empty();
    Ok(photos.into_iter().filter(has_some).collect())
}

/// A listing as its seller is shown it, and what stops it.
struct Judged {
    id: String,
    item: Value,
    stopped: Option<Stopped>,
}

impl Judged {
    fn of(facts: Facts, listing: Result<New, Stopped>) -> Self {
        let ready = listing.as_ref().ok();
        let on_ebay = match &listing {
            Err(Stopped::OnEbay(slab)) => Some(slab),
            _ => None,
        };
        Self {
            item: item(&facts, ready, on_ebay),
            id: facts.listing_id,
            stopped: listing.err(),
        }
    }

    fn is_stopped_by(&self, problem: Problem) -> bool {
        self.stopped.as_ref().and_then(Stopped::problem) == Some(problem)
    }
}

/// `present`
fn item(facts: &Facts, ready: Option<&New>, on_ebay: Option<&Slab>) -> Value {
    let [title, subtitle, _] = &facts.listing.texts;
    json!({
        "listingId": facts.listing_id,
        "inventoryItemId": facts.item_id,
        "title": title.as_ref().unwrap_or(&facts.listing_id),
        "subtitle": subtitle,
        "priceMinor": ready.map(|listing| listing.price),
        "quantity": ready.map(|listing| listing.quantity),
        "onEbay": on_ebay,
    })
}

/// `group`: how many there are, and the first of them.
fn group(items: impl Iterator<Item = Value>) -> Value {
    let (mut first, mut count) = (Vec::new(), 0_usize);
    for item in items {
        count += 1;
        if count <= SHOWN {
            first.push(item);
        }
    }
    json!({ "count": count, "items": first })
}

/// A listing the seller asked for. It waits, or eBay refused it.
struct Row {
    is_waiting: bool,
    reason: Option<String>,
    message: Option<String>,
}

/// `readNewListingRows`
async fn asked(handler: &Handler<'_>, of: &Of) -> Result<HashMap<String, Row>, Error> {
    let rows = handler.rows(ASKED, &[&of.connection, &of.account]).await?;
    let rows = rows.iter().map(|row| {
        let read = || {
            let asked = Row {
                is_waiting: row.try_get(1).ok()?,
                reason: row.try_get(2).ok()?,
                message: row.try_get(3).ok()?,
            };
            Some((row.try_get(0).ok()?, asked))
        };
        read().ok_or(Error::State)
    });
    rows.collect()
}

async fn listings(of: &Sellers, which: Of, asking: Option<Asking>) -> Result<Value, Stop> {
    let photos = photos(of, &which.account).await?;
    // Before anything is locked, so that one without room can still be answered elsewhere.
    let room = room::makes(photos.len() * EACH).await;
    room.map_err(|why| Stop::Failed(Failed::from(why)))?;
    let custody = Arc::clone(&of.custody);
    within(&of.channels, async move |handler| {
        let (_, standing) = match chosen(handler, &custody, &which).await? {
            Ok(chosen) => chosen,
            Err(why) => return Ok(Err(why)),
        };
        let account = &which.account;
        let stream = scans(&standing.scope.binding_id);
        let head = head(handler, &stream, account).await?;
        let last = head.as_ref().map(|head| &head.scan);
        let ground = match ground(handler, account, &standing.scope, standing.setup, last).await {
            Ok(ground) => ground,
            Err(checks::Stop::Refused(why)) => return Ok(Err(why.as_str())),
            Err(checks::Stop::Failed(error)) => return Err(error),
        };
        match (ground.scope, ground.need) {
            (Some(scope), None) => judged(handler, &which, &scope, &photos, asking).await,
            (_, need) if asking.is_some() => Ok(Err(match need {
                Some(Need::Access) => "read-only",
                _ => Refusal::GenerationConflict.as_str(),
            })),
            (_, need) => Ok(Ok(json!({
                "needs": need.map(Need::as_str),
                "ready": group([].into_iter()),
                "waiting": waiting(handler, &which).await?,
                "refused": group([].into_iter()),
                "problems": [],
                "withoutPhoto": 0,
            }))),
        }
    })
    .await
}

/// What the seller asked for stays asked for, whatever has to happen first.
async fn waiting(handler: &Handler<'_>, of: &Of) -> Result<Value, Error> {
    let rows = asked(handler, of).await?;
    let waiting = rows.iter().filter(|(_, row)| row.is_waiting);
    let waiting: Vec<&str> = waiting.map(|(id, _)| id.as_str()).collect();
    let facts = facts(handler, &of.account, &of.connection, &waiting).await?;
    Ok(group(facts.iter().map(|facts| item(facts, None, None))))
}

/// Everything the seller has for eBay, after what they ask for was taken down.
async fn judged(
    handler: &Handler<'_>,
    of: &Of,
    scope: &judge::Scope,
    photos: &Photos,
    asking: Option<Asking>,
) -> Done<Value> {
    let Of {
        account,
        connection,
    } = of;
    let mut rows = asked(handler, of).await?;
    let ids: HashSet<&str> = (photos.keys().chain(rows.keys()))
        .map(String::as_str)
        .collect();
    let ids: Vec<&str> = ids.into_iter().collect();
    let facts = facts(handler, account, connection, &ids).await?;
    let judged = facts.into_iter().map(|facts| {
        let listing = match photos.contains_key(&facts.listing_id) {
            true => judge(scope, &facts),
            false => Err(Stopped::Unavailable),
        };
        match listing {
            Err(Stopped::Unread) => Err(Error::State),
            listing => Ok(Judged::of(facts, listing)),
        }
    });
    let judged: Vec<Judged> = judged.collect::<Result<_, _>>()?;
    if let Some(Asking { wanted, context }) = asking {
        let asked_for = judged.iter().filter(|it| it.stopped.is_none());
        let asked_for = asked_for.filter(|it| match (&wanted, rows.get(&it.id)) {
            (Wanted::These(ids), _) => ids.contains(&it.id),
            (Wanted::Ready, row) => row.is_none(),
            (Wanted::Refused, row) => row.is_some_and(|row| !row.is_waiting),
        });
        let listings = asked_for.map(|it| json!({ "listingId": it.id, "photos": photos[&it.id] }));
        let listings: Vec<Value> = listings.collect();
        if listings.is_empty() {
            return Ok(Err(Refusal::GenerationConflict.as_str()));
        }
        let listings = Value::Array(listings);
        handler
            .run(ASK, &[connection, account, &listings, &context])
            .await?;
        rows = asked(handler, of).await?;
    }
    let with_photo: Vec<&str> = photos.keys().map(String::as_str).collect();
    let linked = scope.scan.assigned.iter();
    let linked: Vec<&str> = linked
        .map(|known| known.link.inventory_item_id.as_str())
        .collect();
    let without = handler
        .rows(
            WITHOUT,
            &[account, connection, &with_photo, &linked, &LEAST],
        )
        .await?;
    let without: i32 = match without.first() {
        Some(row) => row.try_get(0).map_err(|_| Error::State)?,
        None => return Err(Error::State),
    };
    Ok(Ok(view(&judged, &rows, without)))
}

/// `NewListingsView` of a seller who can list.
fn view(judged: &[Judged], rows: &HashMap<String, Row>, without: i32) -> Value {
    let is_waiting = |it: &&Judged| rows.get(&it.id).is_some_and(|row| row.is_waiting);
    let told = |it: &Judged| it.item.clone();
    let ready = judged
        .iter()
        .filter(|it| it.stopped.is_none() && !rows.contains_key(&it.id));
    let waiting = judged
        .iter()
        .filter(is_waiting)
        .filter(|it| !it.is_stopped_by(Problem::Setup));
    let refused = judged
        .iter()
        .filter(|it| it.stopped.is_none() && !is_waiting(it));
    let refused = refused.filter_map(|it| {
        let row = rows.get(&it.id)?;
        let reason = row.reason.as_ref().filter(|reason| !reason.is_empty())?;
        let mut item = told(it);
        item["reason"] = reason.as_str().into();
        item["message"] = row.message.clone().into();
        Some(item)
    });
    let problems = Problem::ALL.into_iter().filter_map(|problem| {
        // One the seller already asked for waits for its location too, so it is named there.
        let of_it = judged.iter().filter(|it| it.is_stopped_by(problem));
        let of_it = of_it.filter(|it| problem == Problem::Setup || !is_waiting(it));
        let found = group(of_it.map(told));
        (found["count"] != 0).then(|| {
            json!({ "problem": problem.as_str(), "count": found["count"], "items": found["items"] })
        })
    });
    json!({
        "needs": null,
        "ready": group(ready.map(told)),
        "waiting": group(waiting.map(told)),
        "refused": group(refused),
        "problems": problems.collect::<Vec<_>>(),
        "withoutPhoto": without,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seller_names_listings_or_all_of_a_kind() {
        let of = |listings: Value| wanted(&json!({ "listings": listings }));
        assert_eq!(of(json!("ready")), Some(Wanted::Ready));
        assert_eq!(of(json!("refused")), Some(Wanted::Refused));
        // A character outside the basic plane counts twice.
        let long = ["a".repeat(128), "\u{1f0cf}".repeat(64)];
        let named = Wanted::These(long.clone().into());
        assert_eq!(of(json!([long[0], long[1], long[0]])), Some(named));
        assert!(of(json!(vec!["a"; SHOWN])).is_some());
        for listings in [
            json!("waiting"),
            json!([]),
            json!(vec!["a"; SHOWN + 1]),
            json!([""]),
            json!(["a".repeat(129)]),
            json!(["\u{1f0cf}".repeat(65)]),
            json!(["a", 1]),
            json!({ "0": "a" }),
            Value::Null,
        ] {
            assert_eq!(of(listings.clone()), None, "{listings}");
        }
        for sent in [
            json!({ "listings": "ready", "more": 1 }),
            json!(["ready"]),
            json!({}),
        ] {
            assert_eq!(wanted(&sent), None, "{sent}");
        }
    }

    fn one(id: &str, stopped: Option<Stopped>) -> Judged {
        Judged {
            id: id.into(),
            item: json!({ "listingId": id }),
            stopped,
        }
    }

    #[test]
    fn each_listing_is_told_where_its_seller_looks_for_it() {
        let stopped = |problem| Some(Stopped::Problem(problem));
        let slab = Slab {
            title: None,
            certificate: "1".into(),
        };
        let judged = [
            one("new", None),
            one("asked", None),
            one("refused", None),
            one("sealed", stopped(Problem::Sealed)),
            one("asked-sealed", stopped(Problem::Sealed)),
            one("setup", stopped(Problem::Setup)),
            one("asked-setup", stopped(Problem::Setup)),
            one("refused-setup", stopped(Problem::Setup)),
            one("slab", Some(Stopped::OnEbay(slab))),
            one("sold", Some(Stopped::Unavailable)),
            one("asked-sold", Some(Stopped::Unavailable)),
        ];
        let rows = judged.iter().filter_map(|it| {
            let is_waiting = it.id.starts_with("asked");
            let is_refused = it.id.starts_with("refused");
            (is_waiting || is_refused).then(|| {
                let row = Row {
                    is_waiting,
                    reason: is_refused.then(|| "unanswered".into()),
                    message: None,
                };
                (it.id.clone(), row)
            })
        });
        let told = view(&judged, &rows.collect(), 4);
        let ids = |group: &Value| {
            let items = group["items"].as_array().unwrap().iter();
            let ids: Vec<_> = items.map(|it| it["listingId"].as_str().unwrap()).collect();
            assert_eq!(group["count"], ids.len());
            ids.join(" ")
        };
        assert_eq!(ids(&told["ready"]), "new");
        assert_eq!(ids(&told["waiting"]), "asked asked-sealed asked-sold");
        assert_eq!(ids(&told["refused"]), "refused");
        let refused = json!({ "listingId": "refused", "reason": "unanswered", "message": null });
        assert_eq!(told["refused"]["items"][0], refused);
        let problems = told["problems"].as_array().unwrap().iter();
        let problems =
            problems.map(|it| format!("{}: {}", it["problem"].as_str().unwrap(), ids(it)));
        assert_eq!(
            problems.collect::<Vec<_>>(),
            [
                "matches: slab",
                "setup: setup asked-setup refused-setup",
                "sealed: sealed"
            ]
        );
        assert_eq!(told["withoutPhoto"], 4);
    }

    #[test]
    fn a_group_tells_its_first_hundred() {
        let told = group((0..250).map(Value::from));
        assert_eq!(told["count"], 250);
        let items = told["items"].as_array().unwrap();
        assert_eq!((items.len(), &items[99]), (SHOWN, &json!(99)));
    }
}
