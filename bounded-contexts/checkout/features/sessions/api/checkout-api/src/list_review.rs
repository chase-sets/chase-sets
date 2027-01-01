//! What stands behind each line of a Sell List: the offer it is for and its terms, the offers that could take a
//! product, and the stock there is of it. `loadCheckoutSellListRawReview` of `queries.ts` and what it asks.

use crate::{
    Row,
    list_readiness::Line,
    list_screen::{self, Reviewed, SELECTED, Viewer, cents},
    listed_options, offer_match,
    readiness::collated,
    sell_list, text, whole,
};
use chase_sets_api_mounts::{
    Answer, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_marketplace_api::for_checkout::{Quotes, Unquoted, coverage};
use chase_sets_projection_runner::time::{self, Parsed};
use futures_util::stream::{self, StreamExt, TryStreamExt};
use serde_json::{Map, Value, json};
use std::{cmp::Ordering, collections::HashMap};

pub(crate) const OFFER: &str = "\
SELECT
  offer_id,
  buyer_account_id,
  catalog_catalog_item_id,
  product_id,
  item_title,
  item_subtitle,
  selected_options,
  product_summary,
  price_amount::text AS price_amount,
  price_currency_code,
  last_stream_version,
  quantity_requested,
  status,
  accepted_seller_account_id,
  accepted_at::text AS accepted_at,
  created_at::text AS created_at,
  updated_at::text AS updated_at
FROM checkout_sell_offer_pages
WHERE offer_id = $1
  AND NOT EXISTS (
    SELECT 1 FROM checkout_buyer_offer_standing AS standing
    WHERE standing.account_id = checkout_sell_offer_pages.buyer_account_id AND standing.offers_away
  )
LIMIT 1";

pub(crate) const EVIDENCE: &str = "\
SELECT
  listing_id,
  status,
  evidence_requirements,
  evidence,
  updated_at
FROM checkout_marketplace_seller_options
WHERE listing_id = $1
LIMIT 1";

pub(crate) const STOCK: &str = "\
SELECT
  item.item_id,
  item.catalog_catalog_item_id,
  item.product_id,
  catalog.language_code AS item_language_code,
  catalog.title AS item_title,
  catalog.subtitle AS item_subtitle,
  item.selected_options,
  NULL::text AS product_summary,
  NULL::jsonb AS product_measure_snapshot,
  item.graded_card,
  location.name AS storage_location_name,
  location.ship_from_code,
  location.ship_from_address,
  GREATEST(item.total_quantity - COALESCE(active_holds.held_quantity, 0), 0)::integer AS available_quantity
FROM checkout_supply_items AS item
INNER JOIN checkout_supply_locations AS location
  ON location.storage_location_id = item.storage_location_id
 AND location.account_id = item.account_id
 AND location.is_archived = false
LEFT JOIN checkout_catalog_items AS catalog
  ON catalog.catalog_item_id = item.catalog_catalog_item_id
LEFT JOIN LATERAL (
  SELECT SUM(hold.quantity)::integer AS held_quantity
  FROM checkout_supply_holds AS hold
  WHERE hold.item_id = item.item_id
    AND hold.status = 'active'
) AS active_holds
  ON true
WHERE item.account_id = $1
  AND item.product_id = ANY($2::text[])
  AND item.catalog_catalog_item_id IS NOT NULL
  AND GREATEST(item.total_quantity - COALESCE(active_holds.held_quantity, 0), 0) > 0
ORDER BY item.updated_at DESC, item.item_id ASC";

/// How many lines are looked at together. Each takes one connection at a time.
const AT_ONCE: usize = 4;

pub(crate) const GONE: &str = "Offer is unavailable.";
pub(crate) const CHANGED: &str = "This offer changed after you added it.";
pub(crate) const OTHER_PRICE: &str = "Offer price changed. Refresh the Sell List review.";
pub(crate) const ACCEPTED: &str = "Offer has already been accepted.";
pub(crate) const UNPRICED: &str = "Offer terms are unavailable.";
/// What Marketplace says of an offer that no listing of the seller can take.
pub(crate) const NO_OFFER: &str = "Offer not found.";
pub(crate) const TOO_FEW: &str = "None of your listings on sale has enough available for this offer. Add stock to one, then accept the offer.";
pub(crate) const NOT_NOW: &str =
    "This offer can't be accepted right now. Try again in a few minutes.";
pub(crate) const OTHER_LISTING: &str = "The listing you added this offer with can't be used right now. You have another one on sale for this item.";
pub(crate) const NO_LISTING: &str = "None of your listings on sale fits this offer. Put yours back on sale, or create one, then accept the offer.";
pub(crate) const NO_MATCH: &str = "No matching offers are currently ready for this product.";
pub(crate) const NO_STANDARD: &str = "Public standard seller terms are temporarily unavailable.";

/// `CheckoutSellListTermsPreview`, which is all a seller is told of a quote.
pub(crate) const TERMS: [&str; 9] = [
    "account_type",
    "basis_amount",
    "marketplace_sales_fee_unit_amount",
    "seller_net_unit_amount",
    "shipping_allowance_percentage_bps",
    "schedule_id",
    "agreement_id",
    "resolved_at",
    "fee_quote_fingerprint",
];

/// What a sale comes to by the standard terms, for each price that was asked about. None where nobody can say.
type Standards = HashMap<String, Option<Value>>;

pub struct Reviewer<'a> {
    pub db: &'a Pool,
    pub quotes: &'a Quotes,
}

/// `getSellPayoutReadiness` and `loadCheckoutSellListRawReview` of an account's list.
pub async fn account(
    reviewer: &Reviewer<'_>,
    seller: &str,
    compares: bool,
    path: &str,
) -> Result<Answer, Failed> {
    let (lines, _) = sell_list::lines(reviewer.db, seller).await?;
    let review = reviewer.reviewed(seller, &lines, compares).await?;
    let payout = sell_list::payout(reviewer.db, seller).await;
    if let Err(failed) = &payout {
        tracing::warn!(
            "whether a seller can be paid could not be read: {}",
            failed.0
        );
    }
    let viewer = Viewer::Seller {
        payout: payout.ok(),
        path,
    };
    list_screen::derive(&lines, review, viewer).map(Answer::ok)
}

/// `loadCheckoutGuestSellListCompositeReview`. A list that is not named has nothing in it.
pub async fn guest(reviewer: &Reviewer<'_>, owner: Option<&str>) -> Result<Answer, Failed> {
    let lines = match owner {
        Some(owner) => sell_list::lines(reviewer.db, owner).await?.0,
        None => Vec::new(),
    };
    let review = Reviewed {
        offers: reviewer.standard_offers(&lines).await?,
        products: Vec::new(),
        stock: Vec::new(),
    };
    list_screen::derive(&lines, review, Viewer::Guest).map(Answer::ok)
}

/// A text that says something.
fn optional<'a>(row: &'a Row, column: &str) -> Option<&'a str> {
    let text = row.get(column).and_then(Value::as_str);
    text.filter(|text| !text.is_empty())
}

fn standard<'a>(standards: &'a Standards, line: &Row) -> Option<&'a Value> {
    standards
        .get(optional(line, "offer_price_amount")?)?
        .as_ref()
}

/// Each once, in the order they come in.
fn distinct<'a>(texts: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut known = Vec::new();
    for text in texts {
        if !known.contains(&text) {
            known.push(text);
        }
    }
    known
}

async fn each<T>(asks: Vec<impl Future<Output = Result<T, Failed>>>) -> Result<Vec<T>, Failed> {
    stream::iter(asks).buffered(AT_ONCE).try_collect().await
}

impl Reviewer<'_> {
    /// `loadCheckoutGuestSellListOfferReviews`: what each Offer would pay a guest, by the standard terms.
    pub async fn standard_offers(&self, lines: &[Row]) -> Result<Vec<Value>, Failed> {
        let priced = |line: &&Row| {
            let is_told = |column| optional(line, column).is_some();
            line["line_type"] == SELECTED
                && is_told("offer_price_amount")
                && is_told("offer_price_currency_code")
        };
        let priced: Vec<&Row> = lines.iter().filter(priced).collect();
        let standards = self.standards(&priced).await?;
        let offers = priced.iter().map(|line| {
            let terms = standard(&standards, line);
            Ok(json!({
                "lineId": text(line, "line_id")?,
                "status": if terms.is_some() { "ready" } else { "unavailable" },
                "terms": terms,
                "comparison": null,
                "message": terms.is_none().then_some(NO_STANDARD),
                "evidence": null,
            }))
        });
        offers.collect()
    }

    /// `listSellListReadinessLines`: each line with what is known of the photos of the listing it is sold from.
    pub async fn lines(&self, seller: &str) -> Result<Vec<Line>, Failed> {
        let (rows, _) = sell_list::lines(self.db, seller).await?;
        let asks = rows.into_iter().map(|row| async move {
            let listing = optional(&row, "listing_id").filter(|_| row["line_type"] == SELECTED);
            let evidence = match listing {
                Some(listing) => complete(&self.evidence(listing).await?),
                None => Value::Null,
            };
            Ok(Line { row, evidence })
        });
        each(asks.collect()).await
    }

    /// Puts what is known now of the photos of each listing in reviews of products that were kept.
    pub async fn look_again(&self, products: &mut [Value]) -> Result<(), Failed> {
        for product in products {
            for target in product["offers"].as_array_mut().ok_or_else(unread)? {
                let listing = target["offer"]["listing_id"].as_str();
                let listing = listing.ok_or_else(unread)?.to_owned();
                target["evidence"] = self.evidence(&listing).await?;
            }
        }
        Ok(())
    }

    pub async fn reviewed(
        &self,
        seller: &str,
        lines: &[Row],
        compares: bool,
    ) -> Result<Reviewed, Failed> {
        let is_offer = |line: &&Row| line["line_type"] == SELECTED;
        let selected = lines.iter().filter(is_offer);
        let selected = selected.filter(|line| optional(line, "offer_id").is_some());
        let selected: Vec<&Row> = selected.collect();
        let products: Vec<&Row> = lines.iter().filter(|line| !is_offer(line)).collect();
        let standards = if compares {
            Some(self.standards(&selected).await?)
        } else {
            None
        };
        let standards = standards.as_ref();
        let asks = selected
            .iter()
            .map(|line| self.selected(seller, line, standards));
        let offers = each(asks.collect()).await?;
        let wanted = products.iter().map(|line| text(line, "product_id"));
        let wanted = wanted.collect::<Result<Vec<&str>, Failed>>()?;
        let taken = selected
            .iter()
            .filter_map(|line| optional(line, "offer_id"));
        let taken: Vec<&str> = taken.collect();
        let most = i64::try_from(products.len()).map_err(|_| unread())?;
        let most = most.saturating_mul(20).clamp(50, 250);
        let matches = offer_match::list(self.db, seller, &wanted, &taken, most).await?;
        let asks = products
            .iter()
            .map(|line| self.product(seller, line, &matches));
        Ok(Reviewed {
            offers,
            products: each(asks.collect()).await?,
            stock: self.stock(seller, &distinct(wanted.into_iter())).await?,
        })
    }

    /// `quotePublicStandardTerms` for each price once.
    async fn standards(&self, lines: &[&Row]) -> Result<Standards, Failed> {
        let prices = lines
            .iter()
            .filter_map(|line| optional(line, "offer_price_amount"));
        let asks = distinct(prices)
            .into_iter()
            .map(|price| async move { Ok((price.to_owned(), self.quotes.standard(price).await)) });
        Ok(each(asks.collect()).await?.into_iter().collect())
    }

    /// `getSellOffer`
    async fn offer(&self, id: &str) -> Result<Option<Row>, Failed> {
        let rows = all(self.db, OFFER, &[Bind::Text(id)]).await?;
        let Some(mut offer) = rows.into_iter().next() else {
            return Ok(None);
        };
        let version = offer.get_mut("last_stream_version").ok_or_else(unread)?;
        *version = sell_list::stream_version(version)?;
        Ok(Some(offer))
    }

    /// A line for one offer.
    async fn selected(
        &self,
        seller: &str,
        line: &Row,
        standards: Option<&Standards>,
    ) -> Result<Value, Failed> {
        let id = text(line, "offer_id")?;
        let offer = self.offer(id).await?;
        let found = offer_match::found(self.db, seller, id).await?;
        let evidence = match &found {
            Some(found) => self.evidence(text(found, "listing_id")?).await?,
            None => Value::Null,
        };
        let listing = optional(line, "listing_id");
        let quoted = match &offer {
            None => Err(Some(GONE.to_owned())),
            Some(offer) if !is_of(offer, line) => Err(Some(CHANGED.to_owned())),
            // What is said of it follows from its status.
            Some(offer) if text(offer, "status")? != "submitted" => Err(None),
            Some(offer) => {
                let price = text(offer, "price_amount")?;
                self.terms(seller, id, listing, price).await
            }
        };
        let standard = standards.map(|standards| standard(standards, line));
        let line_id = text(line, "line_id")?;
        Ok(match quoted {
            Ok(terms) => {
                let comparison = standard.map(|standard| compared(&terms, standard));
                json!({
                    "lineId": line_id,
                    "status": "ready",
                    "terms": terms,
                    "comparison": comparison,
                    "message": null,
                    "evidence": evidence,
                })
            }
            Err(why) => {
                let usable = found.as_ref().filter(|found| found["can_fulfill"] == true);
                let usable = usable.map(|found| text(found, "listing_id")).transpose()?;
                let is_other = usable.is_some() && usable != listing;
                let is_changed = offer.as_ref().is_some_and(|offer| !is_of(offer, line));
                json!({
                    "lineId": line_id,
                    "status": "unavailable",
                    "terms": null,
                    "comparison": standard.map(|standard| json!({
                        "status": "final-unavailable",
                        "standardPreview": standard,
                        "changedFields": [],
                    })),
                    "message": refused(offer.as_ref(), why, found.as_ref(), is_other)?,
                    "evidence": evidence,
                    "currentListingId": usable.filter(|_| is_other || is_changed),
                })
            }
        })
    }

    /// `quoteOfferAcceptanceTerms`
    async fn terms(
        &self,
        seller: &str,
        offer: &str,
        listing: Option<&str>,
        price: &str,
    ) -> Result<Value, Unquoted> {
        let quote = match listing {
            Some(listing) => {
                let quote = self.quotes.acceptance(seller, offer, listing).await?;
                // Marketplace may know a price that Checkout has not heard of.
                let basis = quote["basis_amount"].as_str().and_then(cents);
                if basis.is_none() || basis != cents(price) {
                    return Err(Some(OTHER_PRICE.to_owned()));
                }
                quote
            }
            None => self.quotes.sale(seller, price).await?,
        };
        let told = TERMS.map(|name| (name.to_owned(), quote[name].clone()));
        Ok(Value::Object(Map::from_iter(told)))
    }

    /// A line for a product: the offers that take of it what the line has, best first.
    async fn product(&self, seller: &str, line: &Row, matches: &[Row]) -> Result<Value, Failed> {
        let mut candidates = Vec::new();
        for offer in matches {
            if offer.get("product_id") == line.get("product_id") {
                candidates.push(Candidate::of(offer)?);
            }
        }
        candidates.sort_by(Candidate::by_price);
        let mut left = whole(line, "quantity")?;
        let mut taken = Vec::new();
        for candidate in candidates {
            if left <= 0 {
                break;
            }
            if candidate.quantity > left {
                continue;
            }
            let listing = Some(text(candidate.offer, "listing_id")?);
            let price = text(candidate.offer, "price_amount")?;
            let quoted = self.terms(seller, candidate.id, listing, price).await;
            // Terms that cannot be had for one offer do not stand in the way of the others.
            let Ok(terms) = quoted else { continue };
            let Ok(evidence) = self.evidence(text(candidate.offer, "listing_id")?).await else {
                continue;
            };
            left -= candidate.quantity;
            let net = terms["seller_net_unit_amount"].as_str().and_then(cents);
            taken.push((net.ok_or_else(unread)?, candidate, terms, evidence));
        }
        taken.sort_by(|(net, offer, ..), (other_net, other, ..)| {
            other_net.cmp(net).then_with(|| offer.by_buyer(other))
        });
        let offers = taken.into_iter().map(|(_, candidate, terms, evidence)| {
            json!({ "offer": candidate.offer, "terms": terms, "evidence": evidence })
        });
        let offers: Vec<Value> = offers.collect();
        let is_ready = !offers.is_empty();
        Ok(json!({
            "lineId": text(line, "line_id")?,
            "status": if is_ready { "ready" } else { "unavailable" },
            "offers": offers,
            "message": (!is_ready).then_some(NO_MATCH),
        }))
    }

    /// `getCheckoutListingEvidenceCoverage`
    async fn evidence(&self, listing: &str) -> Result<Value, Failed> {
        let rows = all(self.db, EVIDENCE, &[Bind::Text(listing)]).await?;
        let row = rows.into_iter().next();
        row.map_or(Ok(Value::Null), |row| proved(&row))
    }

    /// `listCheckoutSellListInventoryItems`
    async fn stock(&self, seller: &str, products: &[&str]) -> Result<Vec<Row>, Failed> {
        if products.is_empty() {
            return Ok(Vec::new());
        }
        let binds = [Bind::Text(seller), Bind::Texts(products)];
        let mut stock = all(self.db, STOCK, &binds).await?;
        for item in &mut stock {
            listed_options(item);
            let address = item.get_mut("ship_from_address").ok_or_else(unread)?;
            *address = addressed(address)?;
        }
        Ok(stock)
    }
}

/// An offer that could take a product, with what it is sorted by.
struct Candidate<'a> {
    offer: &'a Row,
    id: &'a str,
    bps: i64,
    price: i64,
    quantity: i64,
    reviews: i64,
    created: Option<i64>,
}

impl<'a> Candidate<'a> {
    fn of(offer: &'a Row) -> Result<Self, Failed> {
        Ok(Self {
            offer,
            id: text(offer, "offer_id")?,
            bps: whole(offer, "offer_to_listing_price_bps")?,
            price: cents(text(offer, "price_amount")?).ok_or_else(unread)?,
            quantity: whole(offer, "quantity_requested")?,
            reviews: whole(offer, "buyer_review_count")?,
            created: match time::parse(text(offer, "created_at")?) {
                Parsed::Ms(at) => Some(at),
                Parsed::NaN | Parsed::Unknown => None,
            },
        })
    }

    /// The one nearest to the price of the listing first.
    fn by_price(&self, other: &Self) -> Ordering {
        let nearer = other.bps.cmp(&self.bps);
        nearer
            .then(other.price.cmp(&self.price))
            .then_with(|| collated(self.id, other.id))
    }

    /// Of those that pay the seller the same. All of them can be filled.
    fn by_buyer(&self, other: &Self) -> Ordering {
        let known = other.reviews.cmp(&self.reviews);
        let newer = match (other.created, self.created) {
            (Some(other), Some(own)) => other.cmp(&own),
            _ => Ordering::Equal,
        };
        known
            .then(newer)
            .then(other.quantity.cmp(&self.quantity))
            .then_with(|| collated(self.id, other.id))
    }
}

/// `selectedOfferMatchesLine`
fn is_of(offer: &Row, line: &Row) -> bool {
    let is_same = |of_line: &str, of_offer: &str| line.get(of_line) == offer.get(of_offer);
    is_same("catalog_catalog_item_id", "catalog_catalog_item_id")
        && (optional(line, "product_id").is_none() || is_same("product_id", "product_id"))
        && is_same("offer_price_amount", "price_amount")
        && is_same("offer_price_currency_code", "price_currency_code")
        && is_same("offer_stream_version", "last_stream_version")
}

/// `selectedOfferUnavailableMessage`
fn refused(
    offer: Option<&Row>,
    why: Unquoted,
    found: Option<&Row>,
    is_other: bool,
) -> Result<String, Failed> {
    let why = why.filter(|why| !why.is_empty());
    let why = why.unwrap_or_else(|| UNPRICED.to_owned());
    let Some(offer) = offer else {
        return Ok(why);
    };
    let status = text(offer, "status")?;
    let said = match (status, found) {
        ("accepted", _) => ACCEPTED,
        ("submitted", _) if why != NO_OFFER => return Ok(why),
        ("submitted", Some(found)) if found["can_fulfill"] != true => TOO_FEW,
        // What Marketplace has against the listing of the line is not known here.
        ("submitted", Some(_)) if !is_other => NOT_NOW,
        ("submitted", _) if is_other => OTHER_LISTING,
        ("submitted", _) => NO_LISTING,
        _ => return Ok(format!("Offer is no longer submitted ({status}).")),
    };
    Ok(said.to_owned())
}

/// `compareTermsWithStandard`
fn compared(terms: &Value, standard: Option<&Value>) -> Value {
    let Some(standard) = standard else {
        return json!({
            "status": "standard-preview-unavailable",
            "standardPreview": null,
            "changedFields": [],
        });
    };
    let price = |of: &Value, name: &str| of[name].as_str().and_then(cents);
    let is_priced = |name: &str| price(terms, name) == price(standard, name);
    let is_same = |name: &str| terms[name] == standard[name];
    let fields = [
        ("seller-net", is_priced("seller_net_unit_amount")),
        (
            "marketplace-fee",
            is_priced("marketplace_sales_fee_unit_amount"),
        ),
        (
            "shipping-allowance",
            is_same("shipping_allowance_percentage_bps"),
        ),
        ("terms-source", is_same("account_type")),
    ];
    let changed = fields.into_iter().filter(|(_, is_same)| !is_same);
    let changed: Vec<&str> = changed.map(|(name, _)| name).collect();
    json!({
        "status": if changed.is_empty() { "same" } else { "changed" },
        "standardPreview": standard,
        "changedFields": changed,
    })
}

/// `toSellListLineEvidenceReadiness`
fn complete(proved: &Value) -> Value {
    if proved.is_null() {
        return Value::Null;
    }
    let of = |name: &str| proved[name].clone();
    let coverage = &proved["coverage"];
    let slots = coverage["slots"].as_array();
    let satisfied = slots.into_iter().flatten();
    let satisfied = satisfied.filter(|slot| slot["satisfied"] == true).count();
    json!({
        "listingId": of("listingId"),
        "ready": coverage["complete"],
        "policyHash": of("policyHash"),
        "policyVersion": of("policyVersion"),
        "unmetCodes": coverage["unmetCodes"],
        "requiredSlotCount": slots.map_or(0, Vec::len),
        "satisfiedSlotCount": satisfied,
        "updatedAt": of("updatedAt"),
    })
}

/// What is kept of the photos a listing was published with, judged now. Null where nothing says what they are
/// judged by.
fn proved(row: &Row) -> Result<Value, Failed> {
    let snapshot = &row["evidence_requirements"];
    let requirements = &snapshot["requirements"];
    if !(requirements.is_object() || requirements.is_array()) {
        return Ok(Value::Null);
    }
    let none = json!([]);
    let evidence = Some(&row["evidence"]).filter(|evidence| evidence.is_array());
    let evidence = evidence.unwrap_or(&none);
    let coverage = coverage(requirements, evidence.as_array().ok_or_else(unread)?)?;
    let status = match text(row, "status")? {
        "seller-unavailable" => "active",
        status => status,
    };
    let mut told = Map::new();
    let mut tell = |name: &str, value: Option<&Value>| {
        if let Some(value) = value {
            told.insert(name.to_owned(), value.clone());
        }
    };
    tell("listingId", row.get("listing_id"));
    tell("listingStatus", Some(&status.into()));
    tell("evidence", Some(evidence));
    tell("policyHash", snapshot.get("policyHash"));
    tell("policyVersion", snapshot.get("policyVersion"));
    tell("requirements", Some(requirements));
    tell("coverage", Some(&coverage));
    tell("updatedAt", row.get("updated_at"));
    Ok(told.into())
}

/// `mapAddressSnapshot`
fn addressed(stored: &Value) -> Result<Value, Failed> {
    let said = |name: &str| {
        let value = stored.get(name).filter(|value| !value.is_null());
        let said = value.map(|value| coerce::string(value).ok_or_else(unread));
        said.transpose()
    };
    let needed = |name: &str, usual: &str| -> Result<String, Failed> {
        Ok(said(name)?.unwrap_or_else(|| usual.to_owned()))
    };
    Ok(json!({
        "name": needed("name", "")?,
        "company": said("company")?,
        "line1": needed("line1", "")?,
        "line2": said("line2")?,
        "city": needed("city", "")?,
        "state": needed("state", "")?,
        "postalCode": needed("postalCode", "")?,
        "country": needed("country", "US")?,
        "phone": said("phone")?,
        "email": said("email")?,
    }))
}

#[cfg(test)]
mod tests;
