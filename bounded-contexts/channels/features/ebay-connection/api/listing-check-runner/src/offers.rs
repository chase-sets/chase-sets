//! What a seller has in eBay's Inventory API, read to the end (`api/listing-discovery.ts`).
use crate::{Keep, Refusal, census::Progress, condition, matching::Assignment, sha256};
use chase_sets_channels_ebay::Ebay;
use chase_sets_projection_runner::js;
use futures_util::future::try_join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};

const PAGE: usize = 100;
/// The most items or offers a check reads, over all its passes.
pub const MOST: usize = 5000;
/// How many items are asked about at once.
const AT_ONCE: usize = 4;
const ANSWER: usize = 1024 * 1024;
const INVENTORY: &str = "/sell/inventory/v1";
/// `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// One offer as a check compares it (`EbayOffer` without what selling changes). Its
/// members are in the order the incumbent's digests have them in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub listing_id: String,
    pub offer_id: String,
    /// The hash of its SKU.
    pub variation: String,
    pub title: Option<String>,
    pub product: Option<String>,
    pub location: Option<String>,
    pub quantity: Option<i64>,
    pub price_usd: Option<String>,
    pub condition: Option<String>,
    pub certificate: Option<String>,
    pub supported: bool,
}

/// One offer as it was read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observed {
    #[serde(flatten)]
    pub offer: Offer,
    /// How many eBay sold from this listing so far, when it says.
    #[serde(default)]
    pub sold: Option<i64>,
    /// Nothing is wrong with the listing except that it has no stock left.
    #[serde(default)]
    pub sold_out: bool,
    /// eBay says the listing is over. Left out while it is up, or when eBay does not say.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ended: bool,
}

/// How far a check got (`ListingCheckpoint`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Checkpoint {
    /// Which inventory it is about.
    pub census: String,
    pub checked: usize,
    pub total: usize,
    pub offers: Vec<Observed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy: Option<Progress>,
}

/// What a check knows of the seller's listings before it reads them.
pub struct Before<'a> {
    pub resume: Option<Checkpoint>,
    /// What the last check linked.
    pub links: &'a [Assignment],
    /// The SKUs behind those links, by their hash.
    pub skus: &'a HashMap<String, String>,
}

/// What a check read.
pub struct Found {
    /// By offer id.
    pub offers: Vec<Observed>,
    /// The SKUs of the whole inventory, by their hash.
    pub skus: HashMap<String, String>,
    /// What was kept last, for what is read next.
    pub kept: Checkpoint,
}

pub(crate) fn text(value: &Value, most: usize) -> Option<&str> {
    value.as_str().filter(|text| {
        !js::trim(text).is_empty() && js::length(text) <= most && !text.contains(|c| c < ' ')
    })
}

/// `Number.isSafeInteger`
pub(crate) fn whole(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MAX_SAFE).then_some(number as i64)
}

pub(crate) fn count(value: &Value) -> Option<usize> {
    usize::try_from(whole(value)?).ok()
}

/// What a truth test in JavaScript says of a member.
fn there(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(_) => true,
    }
}

type Fields = Map<String, Value>;

fn record(value: &Value) -> Result<&Fields, Refusal> {
    value.as_object().ok_or(Refusal::Incomplete)
}

static NOTHING: Value = Value::Null;

fn member<'a>(fields: &'a Fields, name: &str) -> &'a Value {
    fields.get(name).unwrap_or(&NOTHING)
}

/// A member that may be left out, or null.
fn within<'a>(fields: &'a Fields, name: &str) -> Result<Option<&'a Fields>, Refusal> {
    match member(fields, name) {
        Value::Null => Ok(None),
        value => record(value).map(Some),
    }
}

/// Every row of a list. Part of one must never make an offer, or a second copy of a slab,
/// disappear. Only addresses made here are asked for, never a link of eBay's.
async fn pages(ebay: &Ebay, token: &str, path: &str, key: &str) -> Result<Vec<Fields>, Refusal> {
    let joined = if path.contains('?') { '&' } else { '?' };
    let mut rows = Vec::new();
    let mut seen = HashMap::new();
    let mut received = 0;
    let mut total = None;
    loop {
        let url = format!("{INVENTORY}{path}{joined}limit={PAGE}&offset={received}");
        let reply = ebay.get(&url, token).await.ok_or(Refusal::Incomplete)?;
        if !reply.ok() {
            return Err(Refusal::Incomplete);
        }
        let mut body = reply.json(ANSWER).await.ok_or(Refusal::Incomplete)?;
        let body = body.as_object_mut().ok_or(Refusal::Incomplete)?;
        let all = count(member(body, "total")).filter(|all| *all <= MOST);
        let all = all.ok_or(Refusal::Incomplete)?;
        let page = match body.remove(key) {
            None if all == 0 => Vec::new(),
            Some(Value::Array(page)) => page,
            _ => return Err(Refusal::Incomplete),
        };
        let says = |name: &str, number: usize| {
            body.get(name)
                .is_none_or(|said| count(said) == Some(number))
        };
        if total.is_some_and(|before| before != all)
            || !says("offset", received)
            || !says("size", page.len())
            || page.len() > PAGE
        {
            return Err(Refusal::Incomplete);
        }
        total = Some(all);
        let listed = page.len();
        let mut here = HashSet::new();
        for row in page {
            let Value::Object(row) = row else {
                return Err(Refusal::Incomplete);
            };
            if key != "offers" || new_offer(&row, &mut here, &mut seen)? {
                rows.push(row);
            }
        }
        received += listed;
        let more = there(body.get("next"));
        if received > all || more != (received < all) || (more && listed != PAGE) {
            return Err(Refusal::Incomplete);
        }
        if received == all {
            return Ok(rows);
        }
    }
}

/// Whether an offer was not on a page before. The same one twice on a page, or another
/// under its id, is no list.
fn new_offer(
    row: &Fields,
    here: &mut HashSet<String>,
    seen: &mut HashMap<String, String>,
) -> Result<bool, Refusal> {
    let offer = text(member(row, "offerId"), 128);
    let listing = within(row, "listing")?.and_then(|it| text(member(it, "listingId"), 128));
    let (identity, shape) = match (offer, listing) {
        (Some(offer), Some(listing)) => (offer.to_owned(), format!("{offer}\0{listing}")),
        (Some(offer), None) => (offer.to_owned(), offer.to_owned()),
        (None, Some(listing)) => {
            let listing = format!("listing:{listing}");
            (listing.clone(), listing)
        }
        (None, None) => return Ok(true),
    };
    if !here.insert(identity.clone()) {
        return Err(Refusal::Incomplete);
    }
    match seen.get(&identity) {
        Some(before) if *before != shape => Err(Refusal::Incomplete),
        Some(_) => Ok(false),
        None => {
            seen.insert(identity, shape);
            Ok(true)
        }
    }
}

/// What an item says of its condition.
struct Stated {
    certificate: Option<String>,
    /// Of eBay's descriptor ids, not translated labels.
    key: Option<String>,
    /// A slab names its grader, its grade and its certificate together.
    complete: bool,
}

fn stated(item: &Fields) -> Result<Stated, Refusal> {
    let mut found: Vec<(String, String)> = Vec::new();
    let entries = match member(item, "conditionDescriptors") {
        Value::Null => &[],
        Value::Array(entries) => entries.as_slice(),
        _ => return Err(Refusal::Incomplete),
    };
    for entry in entries {
        let row = record(entry)?;
        let id = text(member(row, "name"), 128).ok_or(Refusal::Incomplete)?;
        let value = if id == condition::CERTIFICATE {
            text(member(row, "additionalInfo"), 30)
        } else {
            match member(row, "values").as_array().map(Vec::as_slice) {
                Some([value]) => text(value, 128),
                _ => None,
            }
        };
        let value = value.ok_or(Refusal::Incomplete)?;
        if found.iter().any(|(before, _)| before == id) {
            return Err(Refusal::Incomplete);
        }
        found.push((id.to_owned(), value.to_owned()));
    }
    let of = |id: &str| {
        let (_, value) = found.iter().find(|(name, _)| name == id)?;
        Some(value.as_str())
    };
    let certificate = condition::certificate(of(condition::CERTIFICATE));
    let (grader, grade) = (
        of(condition::GRADER).is_some(),
        of(condition::AWARDED).is_some(),
    );
    let some = grader || grade || certificate.is_some();
    let all = grader && grade && condition::identifying(certificate.as_deref()).is_some();
    found.retain(|(id, _)| id != condition::CERTIFICATE);
    Ok(Stated {
        key: text(member(item, "condition"), 128).map(|stated| condition::key(stated, &found)),
        certificate,
        complete: !some || all,
    })
}

/// `/^\d+(?:\.\d{1,2})?$/`
pub(crate) fn amount(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    match text.split_once('.') {
        Some((whole, cents)) => digits(whole) && digits(cents) && cents.len() <= 2,
        None => digits(text),
    }
}

/// An offer of an item, or None for one that was never published.
fn offer(row: &Fields, sku: &str, item: &Fields) -> Result<Option<Observed>, Refusal> {
    if member(row, "sku") != sku {
        return Err(Refusal::Incomplete);
    }
    if unpublished(row) {
        return Ok(None);
    }
    let listing = record(member(row, "listing"))?;
    let listing_id = text(member(listing, "listingId"), 128).ok_or(Refusal::Incomplete)?;
    let offer_id = text(member(row, "offerId"), 128).ok_or(Refusal::Incomplete)?;
    let price = match within(row, "pricingSummary")? {
        Some(summary) => within(summary, "price")?,
        None => None,
    };
    let price = price.and_then(|price| {
        let value = text(member(price, "value"), 24)?;
        (member(price, "currency") == "USD" && amount(value)).then(|| value.to_owned())
    });
    let product = within(item, "product")?;
    let of = |name, most| {
        let value = text(member(product?, name), most)?;
        Some(value.to_owned())
    };
    let stated = stated(item)?;
    let quantity = whole(member(row, "availableQuantity"));
    let status = member(listing, "listingStatus");
    let sellable = member(row, "status") == "PUBLISHED"
        && member(listing, "listingOnHold") != &Value::Bool(true)
        && member(row, "format") == "FIXED_PRICE"
        && member(row, "marketplaceId") == "EBAY_US"
        && row.get("lotSize").is_none_or(|lot| whole(lot) == Some(1))
        && stated.complete
        && price.is_some();
    let some = quantity.is_some_and(|n| n > 0 && (stated.certificate.is_none() || n == 1));
    Ok(Some(Observed {
        sold: whole(member(listing, "soldQuantity")).filter(|sold| *sold >= 0),
        sold_out: sellable
            && quantity == Some(0)
            && (status == "ACTIVE" || status == "OUT_OF_STOCK"),
        ended: member(row, "status") == "UNPUBLISHED"
            || status == "ENDED"
            || status == "EBAY_ENDED",
        offer: Offer {
            listing_id: listing_id.to_owned(),
            offer_id: offer_id.to_owned(),
            variation: sha256(sku),
            title: of("title", 160),
            product: of("epid", 128),
            location: text(member(row, "merchantLocationKey"), 128).map(str::to_owned),
            quantity,
            price_usd: price,
            condition: stated.key,
            certificate: stated.certificate,
            supported: sellable && status == "ACTIVE" && some,
        },
    }))
}

fn unpublished(row: &Fields) -> bool {
    member(row, "status") == "UNPUBLISHED" && !there(row.get("listing"))
}

fn offers_of(sku: &str) -> String {
    let mut query = form_urlencoded::Serializer::new(String::new());
    query.append_pair("sku", sku);
    format!("/offer?{}", query.finish())
}

/// An offer's listing and the hash of its SKU, which together are one offer too.
type Place = (String, String);

/// Every offer a seller has (`discoverEbayOffers`). What was read before is not read again
/// while the seller's inventory is the same.
pub async fn discover(
    ebay: &Ebay,
    token: &str,
    before: Before<'_>,
    keep: &mut impl Keep,
) -> Result<Found, Refusal> {
    let mut items = Vec::new();
    let mut skus = HashMap::new();
    let mut listed = String::new();
    for item in pages(ebay, token, "/inventory_item", "inventoryItems").await? {
        let sku = text(member(&item, "sku"), 50).ok_or(Refusal::Incomplete)?;
        let sku = sku.to_owned();
        if skus.insert(sha256(&sku), sku.clone()).is_some() {
            return Err(Refusal::Incomplete);
        }
        let item = Value::Object(item);
        listed.push_str(&js::stringify(&item));
        listed.push('\n');
        items.push((sku, item));
    }
    // Not the incumbent's digest, whose text has eBay's own order of members: a check that
    // changes hands while it reads starts over once.
    let census = sha256(&listed);
    drop(listed);
    let mut kept = match before.resume.filter(|so_far| so_far.census == census) {
        Some(so_far) => so_far,
        None => {
            let so_far = Checkpoint {
                census,
                checked: 0,
                total: items.len(),
                offers: Vec::new(),
                legacy: None,
            };
            keep.save(&so_far).await?;
            so_far
        }
    };
    let place = |offer: &Offer| (offer.listing_id.clone(), offer.variation.clone());
    let mut by_offer: HashMap<String, Place> = HashMap::new();
    let mut places: HashSet<Place> = HashSet::new();
    for Observed { offer, .. } in &kept.offers {
        by_offer.insert(offer.offer_id.clone(), place(offer));
        places.insert(place(offer));
    }
    while kept.checked < items.len() {
        let batch = &items[kept.checked..items.len().min(kept.checked + AT_ONCE)];
        let asked = batch.iter().map(|(sku, item)| async move {
            let rows = pages(ebay, token, &offers_of(sku), "offers").await?;
            let item = record(item)?;
            let read = |row: &Fields| offer(row, sku, item).transpose();
            rows.iter().filter_map(read).collect::<Result<Vec<_>, _>>()
        });
        for observed in try_join_all(asked).await?.into_iter().flatten() {
            let here = place(&observed.offer);
            match by_offer.get(&observed.offer.offer_id) {
                // Seen again, it is one offer.
                Some(before) if *before == here => {}
                // No answer has one offer in two places.
                Some(_) => return Err(Refusal::Incomplete),
                // Nor two offers in one.
                None if !places.insert(here.clone()) => return Err(Refusal::Incomplete),
                None => {
                    by_offer.insert(observed.offer.offer_id.clone(), here);
                    kept.offers.push(observed);
                }
            }
        }
        if kept.offers.len() > MOST {
            return Err(Refusal::Incomplete);
        }
        kept.checked += batch.len();
        kept.total = items.len();
        kept.legacy = None;
        keep.save(&kept).await?;
    }
    let sku = |hash: &str| before.skus.get(hash).or_else(|| skus.get(hash));
    let mut verified = HashSet::new();
    // Paging can lose an offer without changing the total. That a linked one is gone is
    // asked again under its own SKU (`verifyMissingOffers`).
    for Assignment { link, .. } in before.links {
        let was = (link.external_listing_id.clone(), link.variation.clone());
        if by_offer.contains_key(&link.external_offer_id) || places.contains(&was) {
            continue;
        }
        // A link from before SKUs were kept has only a hash. A complete list can end it.
        let Some(sku) = sku(&link.variation) else {
            continue;
        };
        if sha256(sku) != link.variation {
            return Err(Refusal::Incomplete);
        }
        if verified.insert(sku) {
            still_missing(ebay, token, sku, &link.variation, &by_offer).await?;
        }
    }
    let mut offers = kept.offers.clone();
    offers.sort_by(|a, b| units(&a.offer.offer_id).cmp(units(&b.offer.offer_id)));
    Ok(Found { offers, skus, kept })
}

/// A text in the order JavaScript compares it.
pub(crate) fn units(text: &str) -> impl Iterator<Item = u16> {
    text.encode_utf16()
}

/// Whether eBay lists nothing under a SKU that was not read before.
async fn still_missing(
    ebay: &Ebay,
    token: &str,
    sku: &str,
    variation: &str,
    by_offer: &HashMap<String, Place>,
) -> Result<(), Refusal> {
    for row in pages(ebay, token, &offers_of(sku), "offers").await? {
        if member(&row, "sku") != sku {
            return Err(Refusal::Incomplete);
        }
        if unpublished(&row) {
            continue;
        }
        let listing = member(record(member(&row, "listing"))?, "listingId").as_str();
        let known = member(&row, "offerId")
            .as_str()
            .and_then(|id| by_offer.get(id));
        let read =
            known.is_some_and(|(id, hash)| Some(id.as_str()) == listing && hash == variation);
        if !read {
            return Err(Refusal::Incomplete);
        }
    }
    Ok(())
}
