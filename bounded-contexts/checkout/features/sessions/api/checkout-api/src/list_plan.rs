//! What a seller means to do with each line of a Sell List, kept with what it was reviewed against:
//! `review-plan-selections.ts` and `review-plan.ts`.

use crate::{
    Row,
    list_readiness::{LISTED, Line, MATCHED},
    list_screen::SELECTED,
    session_change::INVALID,
    session_state::Stop,
    text, whole,
};
use chase_sets_api_mounts::{Failed, coerce, money, rows::unread};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Value, json};

pub(crate) const MISSHAPEN: &str = "Sell List review selections are invalid.";
/// Marketplace accepts, and Ordering orders, at most this many Offers as one batch.
const MOST: usize = 100;

/// `SellListReviewSelections`
#[derive(Debug, Default, PartialEq)]
pub struct Selections {
    bulk: Vec<String>,
    lines: Vec<Selection>,
}

#[derive(Debug, Default, PartialEq)]
struct Selection {
    line: String,
    fingerprint: String,
    /// Each an Offer and the hash of its terms.
    offers: Vec<(String, String)>,
    listing: Option<Listing>,
}

#[derive(Debug, Default, PartialEq)]
struct Listing {
    item: String,
    price: String,
    currency: String,
    most: String,
}

fn trimmed(value: Option<&Value>) -> Option<String> {
    match value {
        None => Some(String::new()),
        Some(value) => value.as_str().map(|text| js::trim(text).to_owned()),
    }
}

fn listed(value: Option<&Value>) -> Option<&[Value]> {
    match value {
        None => Some(&[]),
        Some(value) => value.as_array().map(Vec::as_slice),
    }
}

impl Selections {
    /// `parseSellListReviewSelections`
    pub fn told(value: &Value) -> Result<Self, Stop> {
        Self::of(value).ok_or_else(|| Stop::refused(INVALID, MISSHAPEN))
    }

    fn of(value: &Value) -> Option<Self> {
        let source = value.as_object()?;
        let bulk = listed(source.get("bulkOfferIds"))?.iter();
        let bulk: Option<Vec<String>> = bulk.map(|id| trimmed(Some(id))).collect();
        let lines = listed(source.get("lines"))?.iter().map(Selection::of);
        Some(Self {
            bulk: bulk?.into_iter().filter(|id| !id.is_empty()).collect(),
            lines: lines.collect::<Option<_>>()?,
        })
    }

    /// Whether an Offer is left out of what is accepted at once.
    fn leaves(&self, offer: Option<&str>) -> bool {
        !self.bulk.is_empty() && !offer.is_some_and(|offer| self.bulk.iter().any(|id| id == offer))
    }
}

impl Selection {
    fn of(value: &Value) -> Option<Self> {
        let line = value.as_object()?;
        let listing = match line.get("fallbackListing") {
            None | Some(Value::Null) => None,
            Some(listing) => {
                let listing = listing.as_object()?;
                Some(Listing {
                    item: trimmed(listing.get("inventoryItemId"))?,
                    price: trimmed(listing.get("priceAmount"))?,
                    currency: trimmed(listing.get("priceCurrencyCode"))?,
                    most: trimmed(listing.get("quantityCap"))?,
                })
            }
        };
        let offers = listed(line.get("productOffers"))?.iter().map(|offer| {
            let offer = offer.as_object()?;
            Some((
                trimmed(offer.get("offerId"))?,
                trimmed(offer.get("feeQuoteFingerprint"))?,
            ))
        });
        Some(Self {
            line: trimmed(line.get("lineId"))?,
            fingerprint: trimmed(line.get("selectedOfferFeeQuoteFingerprint"))?,
            offers: offers.collect::<Option<_>>()?,
            listing,
        })
    }

    /// The Offers of a product line each once, with the hash that was sent with the first of its name.
    fn once(&self) -> Vec<(&str, &str)> {
        let mut known: Vec<(&str, &str)> = Vec::new();
        for (offer, fingerprint) in &self.offers {
            if !offer.is_empty() && !known.iter().any(|(id, _)| id == offer) {
                known.push((offer, fingerprint));
            }
        }
        known
    }
}

/// `getCheckoutSellOfferMatch`: what Checkout knows of an Offer the seller can accept.
pub trait Offers: Sync {
    fn found(&self, offer: &str) -> impl Future<Output = Result<Option<Row>, Failed>> + Send;
}

/// `SellListReviewPlan`
pub async fn plan(
    lines: &[Line],
    selections: &Selections,
    offers: &impl Offers,
) -> Result<Value, Failed> {
    let mut planned = Vec::new();
    for Line { row, .. } in lines {
        let id = text(row, "line_id")?;
        let selection = selections
            .lines
            .iter()
            .find(|selection| selection.line == id);
        planned.push(if row["line_type"] == SELECTED {
            selected(row, selection, selections)?
        } else {
            product(row, selection, selections, offers).await?
        });
    }
    Ok(json!({ "version": 1, "lines": planned }))
}

fn selected(
    row: &Row,
    selection: Option<&Selection>,
    selections: &Selections,
) -> Result<Value, Failed> {
    let title = text(row, "item_title")?;
    let name = |column: &str| {
        row.get(column)
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
    };
    let (offer, listing) = (name("offer_id"), name("listing_id"));
    let fingerprint = selection.map(|selection| selection.fingerprint.as_str());
    let mut skipped = Vec::new();
    let mut chosen = Value::Null;
    if selections.leaves(offer) {
        // It stays in the list for another time.
    } else if offer.is_none() || listing.is_none() {
        skipped.push(format!("{title}: selected offer is missing."));
    } else if fingerprint.is_none_or(str::is_empty) {
        skipped.push(format!("{title}: offer terms need refresh."));
    } else {
        chosen =
            json!({ "offerId": offer, "listingId": listing, "feeQuoteFingerprint": fingerprint });
    }
    told(row, SELECTED, chosen, Vec::new(), Value::Null, skipped)
}

async fn product(
    row: &Row,
    selection: Option<&Selection>,
    selections: &Selections,
    known: &impl Offers,
) -> Result<Value, Failed> {
    let title = text(row, "item_title")?;
    let mut left = whole(row, "quantity")?;
    let (mut targets, mut skipped) = (Vec::new(), Vec::new());
    let offers = selection.map(Selection::once).unwrap_or_default();
    for (id, fingerprint) in offers {
        if selections.leaves(Some(id)) {
            continue;
        }
        let Some(offer) = known.found(id).await? else {
            skipped.push(format!("{title}: Offer match not found."));
            continue;
        };
        let quantity = whole(&offer, "quantity_requested")?;
        if offer["product_id"] != row["product_id"] {
            skipped.push(format!(
                "{title}: matching offer {id} no longer matches this product."
            ));
        } else if quantity > left {
            skipped.push(format!(
                "{title}: matching offer {id} exceeds remaining quantity."
            ));
        } else if fingerprint.is_empty() {
            skipped.push(format!("{title}: matching offer terms need refresh."));
        } else {
            left -= quantity;
            targets.push(Target::of(id, fingerprint, quantity, &offer)?);
        }
    }
    let mut listing = Value::Null;
    let is_bulk = !selections.bulk.is_empty();
    match selection.and_then(|selection| selection.listing.as_ref()) {
        _ if left <= 0 || is_bulk => {}
        None => skipped.push(format!(
            "{title}: matching offers do not cover the requested quantity."
        )),
        Some(asked) => {
            // `Math.min` of what is left and what was asked for, which is no number for some texts.
            let most = match asked.most.as_str() {
                "" => Some(left),
                most => {
                    let most = coerce::number_of(most);
                    let most = if most.is_nan() {
                        most
                    } else {
                        most.min(left as f64)
                    };
                    (most.fract() == 0.0 && most >= 1.0).then_some(most as i64)
                }
            };
            let is_said = ![&asked.item, &asked.price, &asked.currency]
                .iter()
                .any(|text| text.is_empty());
            match most.filter(|most| is_said && *most >= 1) {
                Some(most) => {
                    listing = json!({
                        "inventoryItemId": asked.item,
                        "priceAmount": asked.price,
                        "priceCurrencyCode": asked.currency,
                        "quantityCap": most,
                    });
                }
                None => skipped.push(format!(
                    "{title}: listing needs inventory, price, currency, and quantity."
                )),
            }
        }
    }
    let targets = for_one_sale(targets)
        .into_iter()
        .map(|target| target.told)
        .collect();
    told(row, "product", Value::Null, targets, listing, skipped)
}

fn told(
    row: &Row,
    kind: &str,
    selected: Value,
    targets: Vec<Value>,
    listing: Value,
    skipped: Vec<String>,
) -> Result<Value, Failed> {
    Ok(json!({
        "lineId": text(row, "line_id")?,
        "lineType": kind,
        "itemTitle": text(row, "item_title")?,
        "productId": row["product_id"],
        "quantity": whole(row, "quantity")?,
        "selectedOffer": selected,
        "productOfferTargets": targets,
        "fallbackListing": listing,
        "skippedReasons": skipped,
    }))
}

/// An Offer a line is matched to, with what they are put in an order by.
#[derive(Debug)]
struct Target {
    id: String,
    cents: i64,
    created: i64,
    told: Value,
}

impl Target {
    fn of(id: &str, fingerprint: &str, quantity: i64, offer: &Row) -> Result<Self, Failed> {
        Ok(Self {
            id: id.to_owned(),
            cents: money::cents(text(offer, "price_amount")?).unwrap_or(0),
            created: match time::parse(text(offer, "created_at")?) {
                Parsed::Ms(at) => at,
                Parsed::NaN | Parsed::Unknown => 0,
            },
            told: json!({
                "offerId": id,
                "listingId": text(offer, "listing_id")?,
                "feeQuoteFingerprint": fingerprint,
                "quantity": quantity,
            }),
        })
    }
}

/// `offersForOneSale`: the best-paying ones, the oldest first among equals. The other units stay in the list.
fn for_one_sale(mut targets: Vec<Target>) -> Vec<Target> {
    if targets.len() > MOST {
        targets.sort_by(|left, right| {
            let better = right.cents.cmp(&left.cents);
            better
                .then(left.created.cmp(&right.created))
                .then_with(|| left.id.cmp(&right.id))
        });
        targets.truncate(MOST);
    }
    targets
}

/// `readinessDecisionsFromReviewPlan`
pub fn decisions(plan: &Value) -> Result<Value, Failed> {
    let (mut actions, mut outcomes) = (Vec::new(), Vec::new());
    for line in plan["lines"].as_array().ok_or_else(unread)? {
        let has = |name: &str| line[name].as_array().is_some_and(|items| !items.is_empty());
        let action = if has("skippedReasons") {
            None
        } else if line["lineType"] == SELECTED && line["selectedOffer"].is_object() {
            Some(SELECTED)
        } else if has("productOfferTargets") {
            Some(MATCHED)
        } else {
            line["fallbackListing"].is_object().then_some(LISTED)
        };
        match action {
            Some(action) => actions.push(json!({ "lineId": line["lineId"], "action": action })),
            None => outcomes.push(json!({ "lineId": line["lineId"], "outcome": "keep-in-list" })),
        }
    }
    Ok(json!({ "lineActions": actions, "lineOutcomes": outcomes }))
}

#[cfg(test)]
mod tests;
