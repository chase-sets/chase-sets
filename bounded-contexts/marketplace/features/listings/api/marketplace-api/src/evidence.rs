//! What a buyer is promised of a listing: the photos and the standing of its seller that the policy in
//! force asks for, and what of it there is. `getListingEvidenceReadiness` and
//! `getListingEvidenceCoverage` of `runtime.ts`.

use crate::{
    Row, counted, documents,
    listing::{self, Owned, unread},
    photos,
    streams::History,
    supply, text, texts,
};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_marketplace_inventory_supply_runner::{
    launch,
    listing::Listing,
    policy::{self, CATALOG_ARRIVED, Digits, Document, Facts, Policy, Requirements, Snapshot},
    readiness::{self, Coverage, Unmet},
};
use chase_sets_marketplace_public_gallery::current;
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};

const CATALOG: &str =
    "SELECT blueprint_id, category_ids FROM marketplace_catalog_items WHERE catalog_item_id = $1";

const SELLER: &str = "SELECT rating_count_as_seller AS review_count, badges \
    FROM marketplace_account_pages WHERE account_id = $1";

const UPDATED: &str = "SELECT updated_at::text AS updated_at FROM marketplace_listing_pages \
    WHERE listing_id = $1 AND account_id = $2";

/// Of a seller whose standing is not enough, which no photo makes up for.
const UNTRUSTED: &str = "seller-trust-requirement-unmet";

/// `resolvePolicy` at `now`, or the policy the TypeScript is compiled with.
async fn in_force(db: &Pool, now: &str) -> Result<(Policy, Option<String>), Failed> {
    let (value, id) = match documents::in_force(db, policy::KEY, now).await? {
        Some(found) => (found.value, Some(found.id)),
        None => (compiled()?, None),
    };
    let policy = Policy::read(&value).map_err(|_| documents::unread())?;
    Ok((policy, id))
}

/// Why nothing can be said of what a listing's evidence must be.
#[derive(Debug, PartialEq)]
pub enum Unjudged {
    /// A rule may ask for more once all that Catalog says of the item has arrived.
    Loading,
    Failed(Failed),
}

impl From<Failed> for Unjudged {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

/// What has to be known of the Catalog Item.
#[derive(Clone, Copy, PartialEq)]
enum Catalog {
    /// What there is of it. A rule by its Blueprint or a Category that is missing asks for nothing.
    Known,
    /// All that a rule may turn on, for a listing that goes on sale or is sold.
    Arrived,
}

/// The policy the TypeScript is compiled with.
pub fn compiled() -> Result<Value, Failed> {
    serde_json::from_str(launch::POLICY).map_err(|_| rows::unread())
}

/// The standing of a seller, as a policy asks about it.
#[derive(Default)]
struct Seller {
    reviews: i64,
    badges: Vec<String>,
}

/// What is, or would be, for sale.
struct Offered<'a> {
    account: &'a str,
    catalog_item: &'a str,
    product: &'a str,
    options: Option<Vec<(&'a str, &'a str)>>,
    graded: bool,
    price: &'a str,
}

impl<'a> Offered<'a> {
    fn of(listing: &'a Listing) -> Result<Self, Failed> {
        Ok(Self {
            account: &listing.account,
            catalog_item: listing.catalog_item.as_deref().unwrap_or_default(),
            product: listing.product.as_deref().unwrap_or_default(),
            options: listing.options().map_err(unread)?,
            graded: listing.graded(),
            price: listing.amount().map_err(unread)?.unwrap_or("0"),
        })
    }

    /// An item of the seller's stock, at a price.
    fn from_stock(item: &'a Row, account: &'a str, price: &'a str) -> Result<Self, Failed> {
        let options = item.get("selected_options").and_then(Value::as_array);
        let options = options.ok_or_else(rows::unread)?.iter().map(|option| {
            // What is no text is no option a rule names.
            let of = |name: &str| option[name].as_str().unwrap_or_default();
            let is_read = !option.is_null();
            is_read
                .then(|| (of("dimensionId"), of("optionId")))
                .ok_or_else(rows::unread)
        });
        Ok(Self {
            account,
            catalog_item: text(item, "catalog_catalog_item_id")?,
            product: text(item, "product_id")?,
            options: Some(options.collect::<Result<_, _>>()?),
            graded: item.get("graded_card").is_some_and(|card| !card.is_null()),
            price,
        })
    }
}

/// What `policy` asks of what is for sale.
async fn asked(
    db: &Pool,
    policy: &Policy,
    document: &Document,
    offered: &Offered<'_>,
    now: &str,
    needed: Catalog,
) -> Result<(Snapshot, Seller), Unjudged> {
    let catalog_item = offered.catalog_item;
    let read = match needed {
        Catalog::Known => CATALOG,
        Catalog::Arrived => CATALOG_ARRIVED,
    };
    let catalog = rows::all(db, read, &[Bind::Text(catalog_item)]).await?;
    let catalog = catalog.first();
    let is_pending = needed == Catalog::Arrived
        && catalog.and_then(|row| row.get("is_pending")) != Some(&Value::Bool(false));
    let categories = texts(catalog.and_then(|row| row.get("category_ids")));
    let seller = rows::all(db, SELLER, &[Bind::Text(offered.account)]).await?;
    let seller = match seller.first() {
        Some(row) => Seller {
            reviews: counted(Some(row), "review_count")?,
            badges: texts(row.get("badges")),
        },
        None => Seller::default(),
    };
    let facts = Facts {
        catalog_item,
        product: offered.product,
        blueprint: catalog.and_then(|row| row.get("blueprint_id")?.as_str()),
        categories: &categories,
        options: offered.options.as_deref(),
        graded: offered.graded,
        price: offered.price,
        reviews: seller.reviews,
        badges: &seller.badges,
    };
    if is_pending && policy.awaits(&facts).ok_or_else(unavailable)? {
        return Err(Unjudged::Loading);
    }
    let snapshot = policy.snapshot(document, &facts, now).map_err(unread)?;
    Ok((snapshot.ok_or_else(unavailable)?, seller))
}

fn unavailable() -> Failed {
    Failed("what a listing's evidence must be is not known".into())
}

/// Where only what is known of the Catalog Item is needed, nothing is waited for.
fn untold(why: Unjudged) -> Failed {
    match why {
        Unjudged::Failed(failed) => failed,
        Unjudged::Loading => unavailable(),
    }
}

/// Whether a listing could be published as it is, and what its seller has to do before that.
pub async fn readiness(db: &Pool, owned: &Owned) -> Result<Value, Failed> {
    let Owned { history, listing } = owned;
    let needed = [
        listing.catalog_item.as_deref(),
        listing.product.as_deref(),
        listing.amount().map_err(unread)?,
    ];
    if needed.iter().any(|given| given.is_none_or(str::is_empty)) {
        return Err(unavailable());
    }
    let offered = Offered::of(listing)?;
    let found = whether(db, &offered, history, &now(), Catalog::Known).await;
    Ok(found.map_err(untold)?.1)
}

/// What the policy in force asks of a listing that is to go on sale or is sold at `at`, as the listing keeps it,
/// and whether it may: `readiness` as it is told.
pub async fn judged(
    db: &Pool,
    listing: &Listing,
    history: &History,
    at: &str,
) -> Result<(Value, Value), Unjudged> {
    let offered = Offered::of(listing)?;
    let (snapshot, told) = whether(db, &offered, history, at, Catalog::Arrived).await?;
    Ok((snapshot.stored, told))
}

/// `previewListingEvidenceReadiness`: the same of an item of the seller's stock that would be listed at a price,
/// before there is a photo. None where the seller has no such item.
pub async fn preview(
    db: &Pool,
    account: &str,
    item: &str,
    price: &str,
) -> Result<Option<Value>, Failed> {
    let Some(item) = supply::single(db, account, item).await? else {
        return Ok(None);
    };
    let offered = Offered::from_stock(&item, account, price)?;
    let found = whether(db, &offered, &History::default(), &now(), Catalog::Known).await;
    Ok(Some(found.map_err(untold)?.1))
}

/// What the policy in force asks of an item of the seller's stock that is listed at a price at `at`.
pub async fn of_stock(
    db: &Pool,
    account: &str,
    item: &Row,
    price: &str,
    at: &str,
) -> Result<Snapshot, Failed> {
    let offered = Offered::from_stock(item, account, price)?;
    let found = whether(db, &offered, &History::default(), at, Catalog::Known).await;
    Ok(found.map_err(untold)?.0)
}

/// What the number of a graded card's certificate must be, by every rule about a listing of it. The
/// listing says of which card, and at what price.
pub async fn certificates(db: &Pool, listing: &Listing) -> Result<Vec<Digits>, Unjudged> {
    let now = now();
    let (policy, id) = in_force(db, &now).await?;
    let document = Document { id, version: None };
    let offered = Offered::of(listing)?;
    let asked = asked(db, &policy, &document, &offered, &now, Catalog::Arrived).await?;
    Ok(asked.0.certificates)
}

async fn whether(
    db: &Pool,
    offered: &Offered<'_>,
    history: &History,
    now: &str,
    needed: Catalog,
) -> Result<(Snapshot, Value), Unjudged> {
    let (policy, id) = in_force(db, now).await?;
    let version = match &id {
        Some(id) => Some(documents::versions(db, id).await?),
        None => None,
    };
    let document = Document { id, version };
    let (snapshot, seller) = asked(db, &policy, &document, offered, now, needed).await?;
    let told = told(&snapshot, &seller, history, now)?;
    Ok((snapshot, told))
}

/// `buildMarketplaceListingEvidenceReadiness`
fn told(
    snapshot: &Snapshot,
    seller: &Seller,
    history: &History,
    now: &str,
) -> Result<Value, Failed> {
    let requirements = &snapshot.requirements;
    let photos = readiness::photos(&history.facts).map_err(unread)?;
    let coverage = readiness::coverage(requirements, &photos, at(now)?).map_err(unread)?;
    let mut actions = Vec::new();
    for unmet in &coverage.unmet {
        let slots = coverage.slots.iter();
        let slots = slots.filter(|filled| filled.photo.err() == Some(*unmet));
        actions.push(json!({
            "code": unmet,
            "localeKey": format!("marketplace.features.listings.evidenceCoverage.{}", code(*unmet)),
            "slotIds": slots.map(|filled| &filled.slot.slot_id).collect::<Vec<_>>(),
        }));
    }
    if !readiness::trusted(requirements, seller.reviews, &seller.badges) {
        actions.push(json!({
            "code": UNTRUSTED,
            "localeKey": format!("marketplace.features.listings.evidenceReadiness.{UNTRUSTED}"),
            "slotIds": [],
        }));
    }
    // The addresses its photos were uploaded to, as the TypeScript route tells them.
    let gallery = current(&photos::folded(&history.facts)?, |_, variant| {
        let address = variant.get("publicUrl");
        address.filter(|address| !address.is_null()).cloned()
    });
    let gallery = gallery.map_err(|_| rows::unread())?;
    let stored = &snapshot.stored;
    Ok(json!({
        "ready": actions.is_empty(),
        "policy": {
            "policyId": stored["policyId"],
            "policyVersion": stored["policyVersion"],
            "policyHash": stored["policyHash"],
            "requirementHash": stored["requirementHash"],
            "evaluatedAt": stored["evaluatedAt"],
            "explanationCodes": stored["explanationCodes"],
        },
        "requirements": stored["requirements"],
        "coverage": covered(&coverage, requirements.minimum_photo_count),
        "nextActions": actions,
        "publicGallery": gallery,
    }))
}

/// The word for what is unmet.
fn code(unmet: Unmet) -> String {
    let word = json!(unmet);
    word.as_str().unwrap_or_default().to_owned()
}

/// `EvidenceCoverageResult`
fn covered(coverage: &Coverage<'_>, least: u32) -> Value {
    let slots = coverage.slots.iter().map(|filled| {
        json!({
            "slotId": filled.slot.slot_id,
            "viewKind": filled.slot.view_kind,
            "satisfied": filled.photo.is_ok(),
            "matchedPhotoId": filled.photo.ok(),
            "unmetCode": filled.photo.err(),
        })
    });
    json!({
        "complete": coverage.unmet.is_empty(),
        "unmetCodes": coverage.unmet,
        "slots": slots.collect::<Vec<_>>(),
        "activePhotoCount": coverage.active,
        "minimumPhotoCount": least,
    })
}

/// `evaluateEvidenceCoverage` of what another context keeps of a listing: the requirements it was published
/// with, and its photos.
pub fn kept(requirements: &Value, photos: &[Value]) -> Result<Value, Failed> {
    let unread = rows::unread;
    let requirements = Requirements::of_photos(requirements).ok_or_else(unread)?;
    let photos = readiness::kept(photos).ok_or_else(unread)?;
    let coverage = readiness::coverage(&requirements, &photos, at(&now())?);
    let coverage = coverage.map_err(|_| unread())?;
    Ok(covered(&coverage, requirements.minimum_photo_count))
}

/// A time in milliseconds. None for what is no time, at which no photo is too old.
fn at(time: &str) -> Result<Option<i64>, Failed> {
    match time::parse(time) {
        Parsed::Ms(at) => Ok(Some(at)),
        Parsed::NaN => Ok(None),
        Parsed::Unknown => Err(Failed("a time could not be read".into())),
    }
}

/// `parseMoment`: the time a caller names, with a date, a time to the second and its offset. The parser
/// also takes a small letter and a space.
fn moment(given: &str) -> Option<i64> {
    let is_plain = given.as_bytes().get(10) == Some(&b'T') && !given.ends_with('z');
    match time::parse(given) {
        Parsed::Ms(at) if is_plain => Some(at),
        _ => None,
    }
}

/// `GET /account/listings/{id}/evidence-coverage`, as of the time a caller names or of none.
pub async fn coverage(
    db: &Pool,
    account: &str,
    id: &str,
    given: Option<&str>,
) -> Result<Answer, Failed> {
    let at = match given.filter(|time| !time.is_empty()).map(moment) {
        Some(None) => return Ok(crate::unread()),
        Some(at) => at,
        None => None,
    };
    let Some(owned) = listing::owned(db, id, account, None).await? else {
        return Ok(listing::not_found());
    };
    let Owned { history, listing } = &owned;
    let now = now();
    let (policy, id_in_force) = in_force(db, &now).await?;
    let document = Document {
        id: id_in_force,
        version: None,
    };
    let offered = Offered::of(listing)?;
    let asked = asked(db, &policy, &document, &offered, &now, Catalog::Known).await;
    let (snapshot, _) = asked.map_err(untold)?;
    let binds = [Bind::Text(id), Bind::Text(account)];
    let updated = rows::all(db, UPDATED, &binds).await?;
    let updated = match updated.first() {
        Some(row) => text(row, "updated_at")?,
        None => &now,
    };
    let photos = readiness::photos(&history.facts).map_err(unread)?;
    let coverage = readiness::coverage(&snapshot.requirements, &photos, at).map_err(unread)?;
    Ok(Answer::ok(json!({
        "listingId": id,
        "listingStatus": listing::status(listing),
        "evidence": photos::folded(&history.facts)?,
        "policyHash": snapshot.stored["policyHash"],
        "policyVersion": null,
        "requirements": snapshot.stored["requirements"],
        "coverage": covered(&coverage, snapshot.requirements.minimum_photo_count),
        "updatedAt": updated,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        listing::tests::{created, facts},
        photos::tests::photo,
        streams::Origin,
    };
    use chase_sets_projection_runner::js;

    const NOW: &str = "2026-12-02T00:00:00.000Z";

    fn policy() -> Policy {
        let selector = json!({
            "catalogItemIds": [], "productIds": [], "blueprintIds": [], "categoryIds": [], "options": [],
            "gradedItem": null, "priceBand": null,
            "seller": { "minimumReviewCount": null, "badgeKeys": [], "riskLevels": [] },
        });
        let slot = |id: &str| {
            json!({
                "slotId": id, "viewKind": id, "minimumWidthPixels": 600, "minimumHeightPixels": null,
                "maximumAgeHours": 12,
            })
        };
        let policy = json!({
            "schemaVersion": 1,
            "rules": [{
                "ruleId": "all", "explanationCode": "all-listings", "priority": 1, "selector": selector,
                "outcome": {
                    "minimumPhotoCount": 3, "requiredSlots": [slot("back"), slot("front")],
                    "sellerTrust": { "satisfaction": "any", "minimumReviewCount": 5, "acceptedBadgeKeys": ["trusted"] },
                    "buyerAcknowledgment": "none",
                },
            }],
        });
        Policy::read(&policy).unwrap()
    }

    fn snapshot(now: &str) -> Snapshot {
        let facts = Facts {
            catalog_item: "cat_1",
            product: "prd_1",
            blueprint: None,
            categories: &[],
            options: Some(&[]),
            graded: false,
            price: "12.00",
            reviews: 0,
            badges: &[],
        };
        let document = Document {
            id: Some("pol_1".into()),
            version: Some(2),
        };
        policy().snapshot(&document, &facts, now).unwrap().unwrap()
    }

    fn history() -> History {
        let mut listed = created();
        let mut late = photo("pho_2");
        late["slotId"] = "back".into();
        late["capturedAt"] = "2026-11-01T00:00:00.000Z".into();
        let mut front = photo("pho_1");
        front["capturedAt"] = "2026-12-01T20:00:00.000Z".into();
        listed["evidence"] = json!([front, late]);
        let facts = facts(&[("created", listed)]);
        let origins = facts.iter().map(|_| Origin {
            account: "acc_1".into(),
            user: "usr_1".into(),
            metadata: json!({}),
        });
        let origins = origins.collect();
        History { facts, origins }
    }

    #[test]
    fn what_a_listing_lacks_is_told_in_the_order_of_its_words() {
        let seller = Seller {
            reviews: 4,
            badges: vec!["new".into()],
        };
        let told = told(&snapshot(NOW), &seller, &history(), NOW).unwrap();
        assert_eq!(told["ready"], false);
        assert_eq!(told["policy"]["policyVersion"], 2);
        assert_eq!(told["policy"]["evaluatedAt"], NOW);
        assert_eq!(
            js::stringify(&told["coverage"]),
            js::stringify(&json!({
                "complete": false,
                "unmetCodes": ["min-photo-count-unmet", "slot-expired"],
                "slots": [
                    { "slotId": "back", "viewKind": "back", "satisfied": false, "matchedPhotoId": null, "unmetCode": "slot-expired" },
                    { "slotId": "front", "viewKind": "front", "satisfied": true, "matchedPhotoId": "pho_1", "unmetCode": null },
                ],
                "activePhotoCount": 2,
                "minimumPhotoCount": 3,
            }))
        );
        assert_eq!(
            js::stringify(&told["nextActions"]),
            js::stringify(&json!([
                { "code": "min-photo-count-unmet", "localeKey": "marketplace.features.listings.evidenceCoverage.min-photo-count-unmet", "slotIds": [] },
                { "code": "slot-expired", "localeKey": "marketplace.features.listings.evidenceCoverage.slot-expired", "slotIds": ["back"] },
                { "code": UNTRUSTED, "localeKey": "marketplace.features.listings.evidenceReadiness.seller-trust-requirement-unmet", "slotIds": [] },
            ]))
        );
        let first = &told["publicGallery"][0];
        assert_eq!(first["assets"][0]["publicUrl"], "https://old.example/a");
        assert_eq!(first.get("assetSet"), None);
    }

    #[test]
    fn a_seller_is_trusted_for_reviews_or_for_a_badge() {
        for (reviews, badge, is_trusted) in
            [(5, "new", true), (0, "trusted", true), (4, "new", false)]
        {
            let seller = Seller {
                reviews,
                badges: vec![badge.into()],
            };
            let told = told(&snapshot(NOW), &seller, &history(), NOW).unwrap();
            let actions = told["nextActions"].as_array().unwrap();
            let missed = actions.iter().any(|action| action["code"] == UNTRUSTED);
            assert_eq!(!missed, is_trusted, "{reviews} {badge}");
        }
    }

    #[test]
    fn a_time_is_read_in_full_or_not_at_all() {
        assert_eq!(at(NOW), Ok(Some(1_796_169_600_000)));
        assert_eq!(at(" "), Ok(None));
        for unread in ["2026-12-01", "tomorrow", "0"] {
            assert!(at(unread).is_err(), "{unread}");
        }
        for (given, read) in [
            (NOW, Some(1_796_169_600_000)),
            ("2026-12-02T02:00:00+02:00", Some(1_796_169_600_000)),
            ("2026-12-02T00:00:00.1239Z", Some(1_796_169_600_123)),
            ("2026-12-02T00:00Z", None),
            ("2026-12-02T00:00:00", None),
            ("2026-12-02t00:00:00Z", None),
            ("2026-12-02T00:00:00z", None),
            ("2026-12-02 00:00:00+00:00", None),
            ("2026-12-02T24:00:00Z", None),
            ("2026-02-29T00:00:00Z", None),
            (" ", None),
        ] {
            assert_eq!(moment(given), read, "{given}");
        }
    }

    #[test]
    fn the_policy_the_typescript_is_compiled_with_is_one_that_can_be_read() {
        assert!(Policy::read(&compiled().unwrap()).is_ok());
    }
}
