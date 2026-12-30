//! One accepted offer against the listing it committed: what
//! `buildAcceptedOfferPlan` checks and prices before anything is claimed.
use crate::{Stop, address, money::Cents, present, text};
use chase_sets_projection_runner::{js, package_plan::Measure};
use serde_json::{Map, Value, json};
use std::{cmp::Ordering, collections::HashMap};

/// The accepted offer, from the fact or from its row of a batch, which is read
/// back under the fact's member names.
#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    id: String,
    pub buyer: String,
    pub listing: String,
    seller: String,
    item: String,
    pub(crate) catalog: String,
    product: String,
    quantity: i64,
    price: Cents,
    fee_bps: i64,
    fee_fixed: Cents,
    fee_cap: Option<Cents>,
    fee_unit: Cents,
    /// The listing's own share when the fact names none.
    allowance_bps: Option<i64>,
    schedule: Option<String>,
    agreement: Option<String>,
    resolved_at: Option<String>,
    destination: Value,
    evidence: Value,
}

impl Offer {
    pub fn read(data: &Map<String, Value>) -> Result<Self, Stop> {
        let member = |name: &str| present(data.get(name));
        // `[...selectedOptions]` throws for a value that is not iterable. The
        // order takes its options from the listing.
        if !matches!(
            data.get("selectedOptions"),
            Some(Value::Array(_) | Value::String(_))
        ) {
            return Err(Stop::Poison);
        }
        // Read to throw as the incumbent does. It is not compared with the net
        // the fee leaves, which is what the order records.
        Cents::parse(data.get("sellerNetUnitAmount"))?;
        let fee_unit = data.get("marketplaceSalesFeeUnitAmount");
        Ok(Self {
            id: text(data, "offerId")?,
            buyer: text(data, "buyerAccountId")?,
            listing: text(data, "listingId")?,
            seller: text(data, "sellerAccountId")?,
            item: text(data, "inventoryItemId")?,
            catalog: text(data, "catalogItemId")?,
            product: text(data, "productId")?,
            quantity: quantity(data.get("quantityRequested"))?,
            price: Cents::positive(data.get("priceAmount"))?,
            fee_bps: match member("marketplaceSalesFeePercentageBps") {
                Some(share) => bps(share)?,
                None => 0,
            },
            fee_fixed: Cents::parse(member("marketplaceSalesFeeFixedAmount").or(fee_unit))?,
            fee_cap: member("marketplaceSalesFeeCapAmount")
                .map(|cap| Cents::positive(Some(cap)))
                .transpose()?,
            fee_unit: Cents::parse(fee_unit)?,
            allowance_bps: member("shippingAllowancePercentageBps")
                .map(bps)
                .transpose()?,
            schedule: untrimmed(member("termsScheduleId"))?,
            agreement: untrimmed(member("termsAgreementId"))?,
            resolved_at: untrimmed(member("termsResolvedAt"))?,
            destination: address::normalize(
                member("shippingDestinationSnapshot").unwrap_or(&Value::Null),
            )?,
            evidence: member("listingEvidenceSnapshot").cloned().into(),
        })
    }
}

/// Text the order trims later. A value with no `trim` throws there.
fn untrimmed(value: Option<&Value>) -> Result<Option<String>, Stop> {
    value
        .map(|value| value.as_str().map(str::to_owned).ok_or(Stop::Poison))
        .transpose()
}

fn whole(value: &Value) -> Option<f64> {
    value.as_f64().filter(|number| number.fract() == 0.0)
}

/// `assertBasisPoints`.
fn bps(value: &Value) -> Result<i64, Stop> {
    whole(value)
        .filter(|share| (0.0..=10_000.0).contains(share))
        .map(|share| share as i64)
        .ok_or(Stop::Poison)
}

/// `ensurePositiveInteger`, within the integer column that keeps it.
fn quantity(value: Option<&Value>) -> Result<i64, Stop> {
    value
        .and_then(whole)
        .filter(|count| (1.0..=f64::from(i32::MAX)).contains(count))
        .map(|count| count as i64)
        .ok_or(Stop::Poison)
}

/// The committed listing as `getOrderingSupplyCandidateByListingId` reads it,
/// whatever its status, its quantity and its item's stock are now: the units
/// are sold, and Inventory decides when the order asks for them.
#[derive(Clone, Debug, PartialEq)]
pub struct Listing {
    seller: String,
    item: String,
    catalog: String,
    product: String,
    title: Option<String>,
    subtitle: Option<String>,
    summary: Option<String>,
    options: Value,
    measure: Value,
    graded: Value,
    origin: Value,
    /// Checked only for an offer without a share of its own.
    allowance_bps: Value,
    /// Units of its item no active hold keeps.
    unheld: i64,
    /// Units per order, per day and per customer account.
    limits: [Option<i64>; 3],
}

/// Units of the listing the buyer already has, today and in all.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    pub day: i64,
    pub customer: i64,
}

impl Listing {
    /// The candidate row.
    pub fn read(row: &Map<String, Value>) -> Result<Self, Stop> {
        let count = |name: &str| match present(row.get(name)) {
            None => Ok(None),
            Some(count) => count.as_i64().map(Some).ok_or(Stop::Shape),
        };
        let optional = |name: &str| match present(row.get(name)) {
            None => Ok(None),
            Some(value) => value
                .as_str()
                .map(str::to_owned)
                .map(Some)
                .ok_or(Stop::Shape),
        };
        Ok(Self {
            seller: text(row, "sellerAccountId")?,
            item: text(row, "inventoryItemId")?,
            catalog: text(row, "catalogItemId")?,
            product: text(row, "productId")?,
            title: optional("itemTitle")?,
            subtitle: optional("itemSubtitle")?,
            summary: optional("productSummary")?,
            options: row.get("selectedOptions").cloned().into(),
            measure: row.get("productMeasureSnapshot").cloned().into(),
            graded: row.get("gradedCard").cloned().into(),
            origin: row.get("shipFromAddress").cloned().into(),
            allowance_bps: row
                .get("shippingAllowancePercentageBps")
                .cloned()
                .ok_or(Stop::Shape)?,
            unheld: count("unheldQuantity")?.ok_or(Stop::Shape)?,
            limits: [
                count("maxUnitsPerOrder")?,
                count("maxUnitsPerDay")?,
                count("maxUnitsPerCustomerAccount")?,
            ],
        })
    }

    /// Whether the buyer's earlier units have to be counted.
    pub fn limited(&self) -> bool {
        self.limits.iter().any(Option::is_some)
    }

    /// `allowedCandidateQuantity` of the units the offer sold.
    fn allowed(&self, offer: &Offer, usage: Usage) -> i64 {
        self.limits
            .iter()
            .zip([0, usage.day, usage.customer])
            .filter_map(|(limit, used)| limit.map(|limit| limit.saturating_sub(used)))
            .fold(offer.quantity, i64::min)
    }

    /// Whether the limits of the listing, still the one the offer was accepted
    /// on, leave the buyer too little.
    pub fn short(&self, offer: &Offer, usage: Usage) -> bool {
        self.matches(offer).is_ok() && self.allowed(offer, usage) < offer.quantity
    }

    /// The committed listing must still be the one the offer was accepted on.
    fn matches(&self, offer: &Offer) -> Result<(), Stop> {
        let same = self.seller == offer.seller
            && self.item == offer.item
            && self.catalog == offer.catalog
            && self.product == offer.product;
        same.then_some(()).ok_or(Stop::Poison)
    }
}

/// What the offers of a batch leave of each item, counted down in the batch's
/// order from what the first offer of the item found.
#[derive(Debug, Default)]
pub struct Stock(HashMap<String, i64>);

impl Stock {
    /// Takes the offer's units when all of them are there, and none otherwise.
    pub fn take(&mut self, offer: &Offer, listing: &Listing) -> bool {
        let left = self.0.entry(offer.item.clone()).or_insert(listing.unheld);
        let there = offer.quantity <= *left;
        if there {
            *left -= offer.quantity;
        }
        there
    }
}

/// An order line, priced, with what decides the order it goes to.
#[derive(Clone, Debug, PartialEq)]
pub struct Priced {
    pub offer: String,
    /// Whether its item's stock still covers it. Inventory cancels a whole
    /// order when it cannot reserve one of its lines, so an offer without
    /// stock gets an order of its own.
    pub in_stock: bool,
    pub listing: String,
    pub buyer: String,
    pub destination: Value,
    pub seller: String,
    pub origin: Value,
    pub product: String,
    pub measure: Option<Measure>,
    pub item: String,
    pub quantity: i64,
    pub unit_price: Cents,
    pub total: Cents,
    pub fee_bps: i64,
    pub fee_fixed: Cents,
    pub fee_cap: Option<Cents>,
    pub fee_unit: Cents,
    pub fee_total: Cents,
    pub net_unit: Cents,
    pub net_total: Cents,
    pub allowance_bps: i64,
    pub schedule: Option<String>,
    pub agreement: Option<String>,
    pub resolved_at: Option<String>,
    /// The line's members that no amount decides.
    pub described: Map<String, Value>,
}

/// The plan of one offer: the buyer's limits, the fee the seller accepted, and the
/// line `normalizeOrderLines` keeps.
pub fn price(
    offer: &Offer,
    listing: &Listing,
    usage: Usage,
    in_stock: bool,
) -> Result<Priced, Stop> {
    listing.matches(offer)?;
    if listing.short(offer, usage) {
        return Err(Stop::Poison);
    }
    let fee = offer.price.share_up(offer.fee_bps)?.plus(offer.fee_fixed)?;
    let fee_unit = offer.fee_cap.map_or(fee, |cap| cap.min(fee));
    if fee_unit != offer.fee_unit {
        return Err(Stop::Poison);
    }
    let net_unit = offer.price.less(fee_unit)?;
    let described = Described {
        listing: &offer.listing,
        item: &listing.item,
        catalog: &listing.catalog,
        product: &listing.product,
        title: listing.title.as_deref().unwrap_or("Item"),
        subtitle: listing.subtitle.as_deref(),
        summary: listing.summary.as_deref(),
        options: &listing.options,
        graded: &listing.graded,
        evidence: &offer.evidence,
    };
    let described = described.members()?;
    Ok(Priced {
        offer: offer.id.clone(),
        in_stock,
        listing: offer.listing.clone(),
        buyer: offer.buyer.clone(),
        destination: offer.destination.clone(),
        seller: listing.seller.clone(),
        origin: address::normalize(&listing.origin)?,
        product: listing.product.clone(),
        measure: match &listing.measure {
            measure @ (Value::Object(_) | Value::Array(_)) => Some(Measure::stored(measure)?),
            _ => None,
        },
        item: required(&listing.item)?.to_owned(),
        quantity: offer.quantity,
        unit_price: offer.price,
        total: offer.price.times(offer.quantity)?,
        fee_bps: offer.fee_bps,
        fee_fixed: offer.fee_fixed,
        fee_cap: offer.fee_cap,
        fee_unit,
        fee_total: fee_unit.times(offer.quantity)?,
        net_unit,
        net_total: net_unit.times(offer.quantity)?,
        allowance_bps: match offer.allowance_bps {
            Some(share) => share,
            None => bps(&listing.allowance_bps)?,
        },
        schedule: offer.schedule.clone(),
        agreement: offer.agreement.clone(),
        resolved_at: offer.resolved_at.clone(),
        described,
    })
}

/// What an order line keeps of its listing and no amount decides.
#[derive(Clone, Copy, Debug)]
pub struct Described<'a> {
    pub listing: &'a str,
    pub item: &'a str,
    pub catalog: &'a str,
    pub product: &'a str,
    pub title: &'a str,
    pub subtitle: Option<&'a str>,
    pub summary: Option<&'a str>,
    /// As the listing's row has them, as the next one.
    pub options: &'a Value,
    pub graded: &'a Value,
    pub evidence: &'a Value,
}

impl Described<'_> {
    /// These members as `normalizeOrderLines` keeps them.
    pub fn members(&self) -> Result<Map<String, Value>, Stop> {
        let described = json!({
            "listingId": required(self.listing)?,
            "inventoryItemId": required(self.item)?,
            "catalogItemId": required(self.catalog)?,
            "productId": required(self.product)?,
            "itemTitle": required(self.title)?,
            "itemSubtitle": optional(self.subtitle),
            "selectedOptions": options(self.options)?,
            "productSummary": optional(self.summary),
            "gradedCard": graded(self.graded)?,
            "listingEvidenceSnapshot": self.evidence,
        });
        match described {
            Value::Object(described) => Ok(described),
            _ => Err(Stop::Shape),
        }
    }
}

/// `normalizeRequiredText`.
pub fn required(value: &str) -> Result<&str, Stop> {
    optional(Some(value)).ok_or(Stop::Poison)
}

/// `normalizeOptionalText`.
pub fn optional(value: Option<&str>) -> Option<&str> {
    value.map(js::trim).filter(|value| !value.is_empty())
}

/// The supply reads' `normalizeVersionSelection`: every entry trimmed, one
/// without a dimension or an option dropped. The batch read runs it over every
/// row before it counts them.
pub fn trimmed(options: &Value) -> Result<Vec<(&str, &str)>, Stop> {
    let entries = options.as_array().map_or(&[][..], Vec::as_slice);
    let mut kept = Vec::with_capacity(entries.len());
    for entry in entries {
        let dimension = entry["dimensionId"].as_str().ok_or(Stop::Poison)?;
        let option = entry["optionId"].as_str().ok_or(Stop::Poison)?;
        kept.extend(optional(Some(dimension)).zip(optional(Some(option))));
    }
    Ok(kept)
}

/// The order's `normalizeVersionSelection`: sorted by dimension, each once.
fn options(stored: &Value) -> Result<Value, Stop> {
    let mut entries = trimmed(stored)?;
    if entries.len() > 1 {
        sort_by_locale(&mut entries, |entry| entry.0)?;
        if entries.windows(2).any(|pair| pair[0].0 == pair[1].0) {
            return Err(Stop::Poison);
        }
    }
    Ok(entries
        .into_iter()
        .map(|(dimension, option)| json!({"dimensionId": dimension, "optionId": option}))
        .collect())
}

/// One character's place in `localeCompare`'s primary order, with whether it
/// is uppercase, for the characters measured.
fn weight(c: char) -> Option<(u8, bool)> {
    Some(match c {
        '_' => (0, false),
        '-' => (1, false),
        '0'..='9' => (2 + (c as u8 - b'0'), false),
        'a'..='z' => (12 + (c as u8 - b'a'), false),
        'A'..='Z' => (12 + (c as u8 - b'A'), true),
        _ => return None,
    })
}

/// Sorts as `localeCompare` over a text of each would, equal ones as they
/// stood. A text with a character that is not measured is not sorted.
pub fn sort_by_locale<T>(items: &mut [T], text: impl Fn(&T) -> &str) -> Result<(), Stop> {
    let is_measured = |item: &T| text(item).chars().all(|c| weight(c).is_some());
    if !items.iter().all(is_measured) {
        return Err(Stop::Shape);
    }
    items.sort_by(|left, right| locale_compare(text(left), text(right)));
    Ok(())
}

/// `left.localeCompare(right)` over measured characters: by primary place, a
/// shorter prefix first, then lowercase first at the first difference in case.
fn locale_compare(left: &str, right: &str) -> Ordering {
    let place = |text: &str| text.chars().map(weight).collect::<Vec<_>>();
    let (left, right) = (place(left), place(right));
    let by = |part: fn(&(u8, bool)) -> u8| {
        let left = left.iter().flatten().map(part);
        left.cmp(right.iter().flatten().map(part))
    };
    by(|place| place.0).then_with(|| by(|place| u8::from(place.1)))
}

/// `gradedCardFromUnknown`, whose output the order keeps as it is.
fn graded(stored: &Value) -> Result<Value, Stop> {
    let member = |name: &str| match present(stored.get(name)) {
        None => Ok(String::new()),
        Some(Value::String(value)) => Ok(js::trim(value).to_owned()),
        // `String(value)`
        Some(value @ (Value::Number(_) | Value::Bool(_))) => Ok(js::stringify(value)),
        Some(_) => Err(Stop::Shape),
    };
    let (company, grade) = (member("gradingCompany")?, member("grade")?);
    if company.is_empty() || grade.is_empty() {
        return Ok(Value::Null);
    }
    Ok(json!({
        "gradingCompany": company,
        "grade": grade,
        "certificationNumber": optional(stored["certificationNumber"].as_str()),
    }))
}
