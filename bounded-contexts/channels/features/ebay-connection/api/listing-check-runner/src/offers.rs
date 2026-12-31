//! What a seller has in eBay's Inventory API, read to the end (`api/listing-discovery.ts`).
use crate::{Keep, Refusal, census::Progress, condition, matching::Assignment, sha256};
use chase_sets_channels_ebay::{ANSWER as REFUSAL, Ebay};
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
/// eBay's number for an offer that is not there, which it gives instead of an empty list.
const NO_OFFER: usize = 25713;
/// How many of eBay's errors are looked at.
const ERRORS: usize = 5;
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

/// Why an offer can't be managed (`EbayOfferBlocker`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Blocker {
    Ended,
    /// Neither up nor said to be over.
    Inactive,
    OnHold,
    Format,
    Marketplace,
    Lot,
    /// A descriptor of its condition has no value that can be read.
    Unreadable,
    Grader,
    Grade,
    Certificate,
    Price,
    /// A quantity is there and can't be read.
    Quantity,
    /// The Inventory API gave none, for the offer or for its item.
    QuantityMissing,
    SoldOut,
    /// More than one of a card that one certificate names.
    Copies,
    /// A card without its details, which the listing search does not have either.
    Descriptors,
    /// The listing search has only a part of them.
    Grading,
    /// The listing search says something else than the Inventory API.
    Contradiction,
}

/// Whether a quantity is there (`EbayQuantityPart`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Part {
    Absent,
    Unreadable,
    Read,
}

/// What the Inventory API said of a quantity that is not known (`EbayUnknownQuantity`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnknownQuantity {
    pub offer: Part,
    pub item: Part,
    /// Other quantities the item has, which are not read here.
    pub beside: Vec<String>,
}

impl UnknownQuantity {
    fn of(item: &Fields, offered: &Value) -> Self {
        let part = |value: &Value| match whole(value) {
            _ if value.is_null() => Part::Absent,
            Some(0..) => Part::Read,
            _ => Part::Unreadable,
        };
        let availability = member(item, "availability");
        let general = availability
            .get("shipToLocationAvailability")
            .unwrap_or(&NOTHING);
        let said = |name: &str| general.get(name).unwrap_or(&NOTHING);
        // Something else in the place of eBay's containers is not a quantity left out.
        let misshapen = [availability, general]
            .iter()
            .any(|it| !it.is_null() && !it.is_object());
        let beside = ["availabilityDistributions", "allocationByFormat"];
        Self {
            offer: part(offered),
            item: if misshapen {
                Part::Unreadable
            } else {
                part(said("quantity"))
            },
            beside: beside
                .into_iter()
                .filter(|name| !said(name).is_null())
                .map(str::to_owned)
                .collect(),
        }
    }

    fn blocker(&self) -> Blocker {
        match (self.offer, self.item) {
            (Part::Absent, Part::Absent) => Blocker::QuantityMissing,
            _ => Blocker::Quantity,
        }
    }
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
    /// The Inventory API gave no details of the card, or its grader and grade without the
    /// certificate.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undescribed: bool,
    /// Which quantities the Inventory API left out, while the one eBay shows is not known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unknown_quantity: Option<UnknownQuantity>,
    /// Why it can't be managed, the first reason first. What an earlier release kept has none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blockers: Vec<Blocker>,
}

impl Observed {
    /// What its blockers make of it (`usable`).
    pub(crate) fn settled(mut self) -> Self {
        self.sold_out = self.blockers == [Blocker::SoldOut];
        self.offer.supported = self.blockers.is_empty();
        self
    }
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

/// eBay's name of something as text. A whole number names the same thing (`identifier`).
pub(crate) fn identifier(value: &Value, most: usize) -> Option<String> {
    match value {
        Value::Number(_) => whole(value).filter(|id| *id > 0).map(|id| id.to_string()),
        _ => text(value, most).map(str::to_owned),
    }
}

/// eBay's own numbers for what it refused, among the first of its errors (`errorNumbers`).
pub(crate) fn numbers(answer: &Value) -> impl Iterator<Item = usize> {
    let errors = answer.get("errors").and_then(Value::as_array);
    let errors = errors.into_iter().flatten().take(ERRORS);
    errors.filter_map(|error| count(error.get("errorId")?))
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
/// disappear. Only addresses made here are asked for, never a link of eBay's. With
/// `may_be_missing`, eBay may say in its own words that a SKU has no offers.
async fn pages(
    ebay: &Ebay,
    token: &str,
    path: &str,
    key: &str,
    may_be_missing: bool,
) -> Result<Vec<Fields>, Refusal> {
    let joined = if path.contains('?') { '&' } else { '?' };
    let mut rows = Vec::new();
    let mut seen = HashMap::new();
    let (mut received, mut offset) = (0, 0);
    let mut total = None;
    loop {
        let url = format!("{INVENTORY}{path}{joined}limit={PAGE}&offset={offset}");
        let reply = ebay.get(&url, token).await.ok_or(Refusal::Incomplete)?;
        if !reply.ok() {
            let may_be = may_be_missing && received == 0 && matches!(reply.status(), 400 | 404);
            let missing = may_be
                && reply
                    .json(REFUSAL)
                    .await
                    .is_some_and(|said| numbers(&said).any(|id| id == NO_OFFER));
            return missing.then_some(rows).ok_or(Refusal::Incomplete);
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
        // eBay documents an item page's size as the number of pages, and sends that of items.
        let sized = says("size", page.len())
            || (key == "inventoryItems" && says("size", all.div_ceil(PAGE)));
        if total.is_some_and(|before| before != all)
            || !says("offset", offset)
            || !sized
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
        // It documents the offset as the page's number, and other reads count rows. The link
        // to the next page shows which.
        let linked = body.get("next").and_then(Value::as_str).and_then(offset_in);
        offset = linked
            .filter(|next| *next == offset + 1)
            .unwrap_or(received);
    }
}

/// The offset a link names: `/[?&]offset=(\d{1,6})(?:&|$)/`.
fn offset_in(next: &str) -> Option<usize> {
    next.match_indices("offset=").find_map(|(at, name)| {
        let said = next[at + name.len()..].split('&').next()?;
        let number = (1..=6).contains(&said.len()) && said.bytes().all(|b| b.is_ascii_digit());
        (next[..at].ends_with(['?', '&']) && number).then(|| said.parse().ok())?
    })
}

/// Whether an offer was not on a page before. The same one twice on a page, or another
/// under its id, is no list.
fn new_offer(
    row: &Fields,
    here: &mut HashSet<String>,
    seen: &mut HashMap<String, String>,
) -> Result<bool, Refusal> {
    let offer = identifier(member(row, "offerId"), 128);
    let listing = within(row, "listing")?.and_then(|it| identifier(member(it, "listingId"), 128));
    let (identity, shape) = match (offer, listing) {
        (Some(offer), Some(listing)) => (offer.clone(), format!("{offer}\0{listing}")),
        (Some(offer), None) => (offer.clone(), offer),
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
    /// Not every descriptor has one value, or a slab names its grader, its grade and its
    /// certificate only in part.
    blockers: Vec<Blocker>,
    /// It has no descriptor, or a slab's certificate is left out.
    undescribed: bool,
}

fn stated(item: &Fields) -> Result<Stated, Refusal> {
    let mut found: Vec<(String, String)> = Vec::new();
    let mut readable = true;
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
        if found.iter().any(|(before, _)| before == id) {
            return Err(Refusal::Incomplete);
        }
        // One without a value that can be read stays in the key, so that it equals no stock.
        readable &= value.is_some();
        found.push((id.to_owned(), value.unwrap_or_default().to_owned()));
    }
    let of = |id: &str| {
        let (_, value) = found.iter().find(|(name, _)| name == id)?;
        Some(value.as_str()).filter(|value| !value.is_empty())
    };
    let certificate = condition::certificate(of(condition::CERTIFICATE));
    let (grader, grade) = (
        of(condition::GRADER).is_some(),
        of(condition::AWARDED).is_some(),
    );
    let slab = grader || grade || certificate.is_some();
    let number = condition::identifying(certificate.as_deref()).is_some();
    let blockers = [
        (!readable, Blocker::Unreadable),
        (readable && slab && !grader, Blocker::Grader),
        (readable && slab && !grade, Blocker::Grade),
        (readable && slab && !number, Blocker::Certificate),
    ];
    let unnumbered = !found.iter().any(|(id, _)| id == condition::CERTIFICATE);
    let undescribed = found.is_empty() || (readable && grader && grade && unnumbered);
    found.retain(|(id, _)| id != condition::CERTIFICATE);
    Ok(Stated {
        key: text(member(item, "condition"), 128).map(|stated| condition::key(stated, &found)),
        certificate,
        blockers: those(blockers),
        undescribed,
    })
}

/// The blockers there are, in their order.
fn those<const N: usize>(blockers: [(bool, Blocker); N]) -> Vec<Blocker> {
    let there = blockers.into_iter().filter(|(there, _)| *there);
    there.map(|(_, blocker)| blocker).collect()
}

/// How many eBay shows buyers (`shownQuantity`): the smaller number of the offer's and the
/// item's. It need not repeat a published offer's when the item has one. One of the offer's
/// that can't be read is unknown, and the item's does not stand in for it.
fn shown_quantity(item: &Fields, offered: &Value) -> Option<i64> {
    let stocked = item
        .get("availability")
        .and_then(|it| it.get("shipToLocationAvailability")?.get("quantity"))
        .and_then(whole);
    if offered.is_null() {
        return stocked;
    }
    let offered = whole(offered)?;
    Some(stocked.map_or(offered, |stocked| offered.min(stocked)))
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
    let listing_id = identifier(member(listing, "listingId"), 128).ok_or(Refusal::Incomplete)?;
    let offer_id = identifier(member(row, "offerId"), 128).ok_or(Refusal::Incomplete)?;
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
    let offered = member(row, "availableQuantity");
    let quantity = shown_quantity(item, offered);
    let unknown = matches!(quantity, None | Some(..0)).then(|| UnknownQuantity::of(item, offered));
    let status = member(listing, "listingStatus");
    // eBay gives a size for lots only, so none, zero and one are all a single item.
    let lot = member(row, "lotSize");
    let single = lot.is_null() || matches!(whole(lot), Some(0 | 1));
    let ended =
        member(row, "status") == "UNPUBLISHED" || status == "ENDED" || status == "EBAY_ENDED";
    let live = member(row, "status") == "PUBLISHED"
        && (status == "ACTIVE" || (status == "OUT_OF_STOCK" && quantity == Some(0)));
    let mut blockers = those([
        (ended, Blocker::Ended),
        (!ended && !live, Blocker::Inactive),
        (
            member(listing, "listingOnHold") == &Value::Bool(true),
            Blocker::OnHold,
        ),
        (member(row, "format") != "FIXED_PRICE", Blocker::Format),
        (
            member(row, "marketplaceId") != "EBAY_US",
            Blocker::Marketplace,
        ),
        (!single, Blocker::Lot),
    ]);
    blockers.extend(stated.blockers);
    if price.is_none() {
        blockers.push(Blocker::Price);
    }
    blockers.extend(match quantity {
        None | Some(..0) => unknown.as_ref().map(UnknownQuantity::blocker),
        Some(0) => Some(Blocker::SoldOut),
        Some(2..) if stated.certificate.is_some() => Some(Blocker::Copies),
        Some(_) => None,
    });
    let observed = Observed {
        sold: whole(member(listing, "soldQuantity")).filter(|sold| *sold >= 0),
        sold_out: false,
        ended,
        undescribed: stated.undescribed,
        unknown_quantity: unknown,
        blockers,
        offer: Offer {
            listing_id,
            offer_id,
            variation: sha256(sku),
            title: of("title", 160),
            product: of("epid", 128),
            location: text(member(row, "merchantLocationKey"), 128).map(str::to_owned),
            quantity,
            price_usd: price,
            condition: stated.key,
            certificate: stated.certificate,
            supported: false,
        },
    };
    Ok(Some(observed.settled()))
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
    for item in pages(ebay, token, "/inventory_item", "inventoryItems", false).await? {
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
    // Where something is linked, only a whole list says that its offer is gone.
    let linked: HashSet<&str> = before
        .links
        .iter()
        .map(|it| it.link.variation.as_str())
        .collect();
    let linked = &linked;
    while kept.checked < items.len() {
        let batch = &items[kept.checked..items.len().min(kept.checked + AT_ONCE)];
        let asked = batch.iter().map(|(sku, item)| async move {
            let unknown = !linked.contains(sha256(sku).as_str());
            let rows = pages(ebay, token, &offers_of(sku), "offers", unknown).await?;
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
    for row in pages(ebay, token, &offers_of(sku), "offers", false).await? {
        if member(&row, "sku") != sku {
            return Err(Refusal::Incomplete);
        }
        if unpublished(&row) {
            continue;
        }
        let listing = identifier(member(record(member(&row, "listing"))?, "listingId"), 128);
        let known = identifier(member(&row, "offerId"), 128).and_then(|id| by_offer.get(&id));
        let read =
            known.is_some_and(|(id, hash)| Some(id) == listing.as_ref() && hash == variation);
        if !read {
            return Err(Refusal::Incomplete);
        }
    }
    Ok(())
}
