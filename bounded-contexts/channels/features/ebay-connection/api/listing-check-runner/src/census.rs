//! Every live listing a seller has, whatever made it, read to the end from eBay's Listing
//! API (`api/legacy-discovery.ts`). Those the Inventory API does not show may sell the
//! same stock.
use crate::{
    Keep, Refusal, condition,
    offers::{Checkpoint, MOST, amount, count, text, units, whole},
    sha256,
};
use chase_sets_channels_ebay::{Ebay, Listings};
use chase_sets_projection_runner::js;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// The most pages of a list, and the most listings on one.
pub const PAGES: usize = 30;
const PAGE: usize = 200;

/// `listingFields` and `activeListingsQuery`. A refusal is asked for by its name only: no
/// wording is needed.
const FIELDS: &str = "
  listingId
  marketplace
  listingOnHoldPolicies { __typename }
  listingTerms { listingFormat lotSize }
  sellerProduct {
    title
    itemCondition {
      conditionDescriptors {
        conditionDescriptor { conditionDescriptorId }
        conditionDescriptorValues { conditionDescriptorValueId }
        additionalInformation
      }
    }
  }
  items {
    sku
    itemSellerProduct { productIdentifiers { ebayProduct { productId } } }
    itemTerms {
      availability { quantityAvailable }
      pricingTerms { fixedPrice { original { value currency } } }
    }
  }";

pub(crate) fn query() -> String {
    format!(
        "query ChaseSetsActiveListings($input: SellerActiveListingSearchInput) {{
  sellerListingSearch {{
    activeListings(searchInput: $input) {{
      __typename
      ... on SellerListingSearchInvalidInput {{
        validationErrors {{ __typename }}
      }}
      ... on SellerListings {{
        listings {{
          listingId
          listing {{
            __typename
            ... on SingleSkuListing {{{FIELDS}
            }}
            ... on VariationListing {{{FIELDS}
            }}
          }}
        }}
        pagination {{ nextCursor totalElements }}
      }}
    }}
  }}
}}"
    )
}

/// Whether a listing states a grader, a grade and a certificate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Graded {
    Complete,
    Partial,
    None,
}

/// What one listing sells (`EbayLegacyItem`). These members, and those of `Listing`, are in
/// the order the incumbent's digests have them in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    /// The hash of its SKU. eBay moves no listing without one.
    pub variation: Option<String>,
    pub product: Option<String>,
    pub quantity: Option<i64>,
    pub price_usd: Option<String>,
    /// None when the listing states no condition of a card, no grader and no grade.
    pub condition: Option<String>,
    pub certificate: Option<String>,
    pub graded: Graded,
}

/// `EbayLegacyListing`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub listing_id: String,
    pub title: Option<String>,
    pub format: Option<String>,
    pub marketplace: Option<String>,
    pub on_hold: bool,
    pub lot_size: Option<i64>,
    pub items: Vec<Item>,
}

/// How far a list was read (`LegacyProgress`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Progress {
    pub cursor: Option<String>,
    pub page: usize,
    pub total: Option<usize>,
    pub done: bool,
    pub listings: Vec<Listing>,
}

/// What is known of a seller's listings outside the Inventory API (`LegacyCensus`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Census {
    /// By listing id.
    Complete(Vec<Listing>),
    /// The seller did not allow Chase Sets to ask.
    NeedsAccess,
    /// eBay answered in a shape that is not known here. It would read the same again.
    Unreadable,
    /// The check used the calls it reserved.
    Deferred,
}

impl Census {
    pub fn status(&self) -> &'static str {
        match self {
            Self::Complete(_) => "complete",
            Self::NeedsAccess => "needs-access",
            Self::Unreadable => "unreadable",
            Self::Deferred => "deferred",
        }
    }

    pub fn listings(&self) -> &[Listing] {
        match self {
            Self::Complete(listings) => listings,
            _ => &[],
        }
    }
}

/// Why a list was not read to its end.
enum Stop {
    /// A list that may only be unfinished, which asking again may help, or no right to go on.
    Refused(Refusal),
    Unreadable,
    Deferred,
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

const INCOMPLETE: Stop = Stop::Refused(Refusal::Incomplete);

/// An answer of another shape than the one asked for.
struct Unreadable;

impl From<Unreadable> for Stop {
    fn from(_: Unreadable) -> Self {
        Self::Unreadable
    }
}

type Read<T> = Result<T, Unreadable>;
type Fields = Map<String, Value>;

/// GraphQL answers exactly what was asked for. From another member, or one that is
/// missing, nothing is inferred.
fn fields<'a>(value: &'a Value, names: &[&str]) -> Read<&'a Fields> {
    let row = value.as_object().ok_or(Unreadable)?;
    let all = row.len() == names.len() && names.iter().all(|name| row.contains_key(*name));
    if all { Ok(row) } else { Err(Unreadable) }
}

fn nullable<'a>(value: &'a Value, names: &[&str]) -> Read<Option<&'a Fields>> {
    match value {
        Value::Null => Ok(None),
        value => fields(value, names).map(Some),
    }
}

fn needed(value: &Value, most: usize) -> Read<String> {
    Ok(text(value, most).ok_or(Unreadable)?.to_owned())
}

/// A text that may be null.
fn stated(value: &Value) -> Read<Option<&str>> {
    match value {
        Value::Null => Ok(None),
        value => value.as_str().map(Some).ok_or(Unreadable),
    }
}

/// A count that may be null.
fn counted(value: &Value) -> Read<Option<i64>> {
    match value {
        Value::Null => Ok(None),
        value => {
            let number = whole(value).filter(|number| *number >= 0);
            number.map(Some).ok_or(Unreadable)
        }
    }
}

struct Grading {
    condition: Option<String>,
    certificate: Option<String>,
    graded: Graded,
}

fn few(entries: &Value) -> Read<&[Value]> {
    let entries = entries.as_array().filter(|list| list.len() <= 32);
    entries.map(Vec::as_slice).ok_or(Unreadable)
}

fn grading(entries: &Value) -> Read<Grading> {
    let mut found: Vec<(String, Option<String>)> = Vec::new();
    for entry in few(entries)? {
        let row = fields(
            entry,
            &[
                "conditionDescriptor",
                "conditionDescriptorValues",
                "additionalInformation",
            ],
        )?;
        let named = fields(&row["conditionDescriptor"], &["conditionDescriptorId"])?;
        let id = needed(&named["conditionDescriptorId"], 16)?;
        if found.iter().any(|(before, _)| *before == id) {
            return Err(Unreadable);
        }
        let values = match &row["conditionDescriptorValues"] {
            Value::Null => &[],
            values => few(values)?,
        };
        let mut ids = Vec::new();
        for value in values {
            let value = fields(value, &["conditionDescriptorValueId"])?;
            ids.push(needed(&value["conditionDescriptorValueId"], 32)?);
        }
        let information = &row["additionalInformation"];
        stated(information)?;
        let value = if id == condition::CERTIFICATE {
            text(information, 30).map(str::to_owned)
        } else {
            ids.pop().filter(|_| ids.is_empty())
        };
        found.push((id, value));
    }
    let of = |id: &str| {
        let (_, value) = found.iter().find(|(name, _)| name == id)?;
        value.as_deref()
    };
    let certificate = condition::certificate(of(condition::CERTIFICATE));
    let card = [of(condition::GRADER), of(condition::AWARDED)];
    let graded = if card == [None, None] && certificate.is_none() {
        Graded::None
    } else if card.iter().all(Option::is_some)
        && condition::identifying(certificate.as_deref()).is_some()
    {
        Graded::Complete
    } else {
        Graded::Partial
    };
    // A descriptor without one value that can be read stays, so that it equals no stock.
    let descriptors: Vec<_> = found
        .into_iter()
        .filter(|(id, _)| id != condition::CERTIFICATE)
        .map(|(id, value)| (id, value.unwrap_or_default()))
        .collect();
    Ok(Grading {
        condition: condition::card_key(&descriptors),
        certificate,
        graded,
    })
}

/// eBay writes a decimal as a text or as a number.
fn price(terms: &Value) -> Read<Option<String>> {
    let terms = fields(terms, &["fixedPrice"])?;
    let Some(fixed) = nullable(&terms["fixedPrice"], &["original"])? else {
        return Ok(None);
    };
    let original = fields(&fixed["original"], &["value", "currency"])?;
    let value = match &original["value"] {
        Value::String(value) => value.clone(),
        value @ Value::Number(_) => js::stringify(value),
        _ => return Err(Unreadable),
    };
    let currency = original["currency"].as_str().ok_or(Unreadable)?;
    Ok((currency == "USD" && amount(&value)).then_some(value))
}

fn item(entry: &Value, grading: Option<&Grading>) -> Read<Item> {
    let item = fields(entry, &["sku", "itemSellerProduct", "itemTerms"])?;
    let sku = stated(&item["sku"])?;
    if sku.is_some_and(|sku| js::length(sku) > 1024) {
        return Err(Unreadable);
    }
    let mut product = None;
    if let Some(about) = nullable(&item["itemSellerProduct"], &["productIdentifiers"])?
        && let Some(named) = nullable(&about["productIdentifiers"], &["ebayProduct"])?
        && let Some(ebay) = nullable(&named["ebayProduct"], &["productId"])?
    {
        product = Some(needed(&ebay["productId"], 64)?);
    }
    let terms = fields(&item["itemTerms"], &["availability", "pricingTerms"])?;
    let available = fields(&terms["availability"], &["quantityAvailable"])?;
    Ok(Item {
        variation: sku.filter(|sku| !js::trim(sku).is_empty()).map(sha256),
        product,
        quantity: counted(&available["quantityAvailable"])?,
        price_usd: price(&terms["pricingTerms"])?,
        condition: grading.and_then(|grading| grading.condition.clone()),
        certificate: grading.and_then(|grading| grading.certificate.clone()),
        graded: grading.map_or(Graded::None, |grading| grading.graded),
    })
}

/// A title on one line. One cut within a character ends in U+FFFD.
fn title(text: &str) -> Option<String> {
    let line = text.replace(|c| c < ' ', " ");
    let units: Vec<u16> = js::trim(&line).encode_utf16().take(160).collect();
    (!units.is_empty()).then(|| String::from_utf16_lossy(&units))
}

fn listing(entry: &Value) -> Read<Listing> {
    let reference = fields(entry, &["listingId", "listing"])?;
    let listing_id = needed(&reference["listingId"], 64)?;
    // A listing of another kind, or one that eBay did not find, is not read as absent.
    let listing = fields(
        &reference["listing"],
        &[
            "__typename",
            "listingId",
            "marketplace",
            "listingOnHoldPolicies",
            "listingTerms",
            "sellerProduct",
            "items",
        ],
    )?;
    let kind = listing["__typename"].as_str();
    let items = listing["items"].as_array().ok_or(Unreadable)?;
    if !matches!(kind, Some("SingleSkuListing" | "VariationListing"))
        || listing["listingId"] != listing_id
        || !(1..=250).contains(&items.len())
    {
        return Err(Unreadable);
    }
    let hold = nullable(&listing["listingOnHoldPolicies"], &["__typename"])?;
    let terms = fields(&listing["listingTerms"], &["listingFormat", "lotSize"])?;
    let product = fields(&listing["sellerProduct"], &["title", "itemCondition"])?;
    let graded = match nullable(&product["itemCondition"], &["conditionDescriptors"])? {
        Some(condition) => Some(grading(&condition["conditionDescriptors"])?),
        None => None,
    };
    // What a slab states describes one card, never every variation.
    let graded = graded.filter(|_| items.len() == 1);
    let items: Read<Vec<_>> = items.iter().map(|it| item(it, graded.as_ref())).collect();
    Ok(Listing {
        listing_id,
        title: stated(&product["title"])?.and_then(title),
        format: Some(needed(&terms["listingFormat"], 32)?),
        marketplace: Some(needed(&listing["marketplace"], 32)?),
        on_hold: hold.is_some(),
        lot_size: counted(&terms["lotSize"])?,
        items: items?,
    })
}

/// What one page says.
enum Page {
    /// Nothing is listed at all.
    Nothing,
    Listed {
        listings: Vec<Listing>,
        total: usize,
        next: Option<String>,
    },
    /// The place in the list is no longer known to eBay.
    Lost,
}

fn page(body: &Value, so_far: &Progress) -> Result<Page, Stop> {
    let first = so_far.page == 0;
    // Refusals, those for asking too much among them, come as errors beside the data.
    let body = body.as_object().ok_or(Unreadable)?;
    if !body
        .keys()
        .all(|name| name == "data" || name == "extensions")
    {
        return Err(Stop::Unreadable);
    }
    let data = fields(
        body.get("data").ok_or(Unreadable)?,
        &["sellerListingSearch"],
    )?;
    let search = fields(&data["sellerListingSearch"], &["activeListings"])?;
    let result = &search["activeListings"];
    let kind = result.get("__typename").and_then(Value::as_str);
    if kind == Some("SellerListingSearchInvalidInput") {
        let refusal = fields(result, &["__typename", "validationErrors"])?;
        let refused = refusal["validationErrors"].as_array().ok_or(Unreadable)?;
        for name in refused {
            fields(name, &["__typename"])?;
        }
        let lost = |name: &Value| name["__typename"] == "SellerListingSearchInvalidPageCursorError";
        // Any other refusal, or one of the first page, is a question Chase Sets got wrong.
        return if first || refused.is_empty() || !refused.iter().all(lost) {
            Err(Stop::Unreadable)
        } else {
            Ok(Page::Lost)
        };
    }
    let result = fields(result, &["__typename", "listings", "pagination"])?;
    if kind != Some("SellerListings") {
        return Err(Stop::Unreadable);
    }
    let rows = match &result["listings"] {
        Value::Null => &[],
        Value::Array(rows) if rows.len() <= PAGE => rows.as_slice(),
        _ => return Err(Stop::Unreadable),
    };
    let Some(pagination) = nullable(&result["pagination"], &["nextCursor", "totalElements"])?
    else {
        // eBay leaves it out only for a seller who has nothing listed.
        let nothing = rows.is_empty() && first;
        return if nothing {
            Ok(Page::Nothing)
        } else {
            Err(INCOMPLETE)
        };
    };
    let total = count(&pagination["totalElements"]).ok_or(Unreadable)?;
    let next = match &pagination["nextCursor"] {
        Value::Null => None,
        cursor => Some(needed(cursor, 2048)?),
    };
    // Listings came or went between two pages.
    if total > MOST || so_far.total.is_some_and(|before| before != total) {
        return Err(INCOMPLETE);
    }
    let listings: Read<Vec<_>> = rows.iter().map(listing).collect();
    Ok(Page::Listed {
        listings: listings?,
        total,
        next,
    })
}

/// The seller's listings, going on from `kept`, which it is kept beside. Only a list whose
/// pages all agree on their number, with none short, counts: a listing that slips between
/// two pages must never look absent.
pub async fn discover(
    ebay: &Ebay,
    token: &str,
    mut kept: Checkpoint,
    keep: &mut impl Keep,
) -> Result<Census, Refusal> {
    match read(ebay, token, &mut kept, keep).await {
        Ok(()) => {
            let mut listings = kept.legacy.unwrap_or_default().listings;
            listings.sort_by(|a, b| units(&a.listing_id).cmp(units(&b.listing_id)));
            Ok(Census::Complete(listings))
        }
        Err(Stop::Unreadable) => Ok(Census::Unreadable),
        Err(Stop::Deferred) => Ok(Census::Deferred),
        Err(Stop::Refused(refusal)) => Err(refusal),
    }
}

async fn read(
    ebay: &Ebay,
    token: &str,
    kept: &mut Checkpoint,
    keep: &mut impl Keep,
) -> Result<(), Stop> {
    let query = query();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let resumed = kept.legacy.get_or_insert_default();
    for (place, listing) in resumed.listings.iter().enumerate() {
        seen.insert(listing.listing_id.clone(), place);
    }
    loop {
        let so_far = kept.legacy.get_or_insert_default();
        if so_far.done {
            return Ok(());
        }
        if so_far.page >= PAGES {
            return Err(INCOMPLETE);
        }
        let pagination = match so_far.page {
            0 => json!({ "maxPageSize": PAGE }),
            page => json!({ "pageCursor": so_far.cursor, "pageIndex": page }),
        };
        if !keep.spend().await? {
            return Err(Stop::Deferred);
        }
        let input = json!({ "pagination": pagination });
        let asked = json!({ "query": query, "variables": { "input": input } });
        let answer = ebay.listings(Listings::Search, token, asked.to_string());
        let (status, body) = answer.await.ok_or(INCOMPLETE)?;
        match status {
            200 => {}
            429 | 500.. => return Err(INCOMPLETE),
            _ => return Err(Stop::Unreadable),
        }
        keep.page(&body);
        match page(&body, so_far)? {
            Page::Lost => {
                // It starts again from the first page, and never skips ahead.
                *so_far = Progress::default();
                keep.save(kept).await?;
                return Err(INCOMPLETE);
            }
            Page::Nothing => {
                *so_far = Progress {
                    page: 1,
                    total: Some(0),
                    done: true,
                    ..Progress::default()
                };
            }
            Page::Listed {
                listings,
                total,
                next,
            } => {
                let nothing = listings.is_empty();
                for listing in listings {
                    match seen.get(&listing.listing_id) {
                        // The same listing again is one listing. One that changed is no list.
                        Some(place) if so_far.listings[*place] == listing => {}
                        Some(_) => return Err(INCOMPLETE),
                        None => {
                            seen.insert(listing.listing_id.clone(), so_far.listings.len());
                            so_far.listings.push(listing);
                        }
                    }
                }
                let read = so_far.listings.len();
                let ends = if next.is_none() {
                    read == total
                } else {
                    !nothing && read < total
                };
                if !ends {
                    return Err(INCOMPLETE);
                }
                so_far.page += 1;
                so_far.total = Some(total);
                so_far.done = next.is_none();
                so_far.cursor = next;
            }
        }
        keep.save(kept).await?;
    }
}
