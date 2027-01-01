//! What a Sell List comes to on its page: `screen-review.ts`. Which lines can go ahead, what stands in the way
//! of the others, and what the seller would be paid. Only a hint: a confirmation decides all of it again.

use crate::{Row, text, whole};
use chase_sets_api_mounts::{Failed, coerce, money, rows::unread};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

pub const USUAL_PATH: &str = "/account/sell-list";
pub const DESK_PATH: &str = "/account/desk/offers";
const SEARCH: &str = "/search";
pub const SELECTED: &str = "selected-offer";
const LISTED: &str = "create-listing";
const STANDARD: &str = "public-standard-seller-terms";

/// What was found out about a list.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Reviewed {
    pub offers: Vec<Value>,
    pub products: Vec<Value>,
    pub stock: Vec<Row>,
}

impl Reviewed {
    /// `CheckoutSellListRawReview`, as it is stored with a confirmation that is prepared.
    pub fn told(self) -> Value {
        json!({
            "offerReviews": self.offers,
            "productOfferReviews": self.products,
            "inventoryItems": self.stock,
        })
    }

    /// None for what is not one.
    pub fn stored(told: &Value) -> Option<Self> {
        let of = |name: &str| told[name].as_array();
        let stock = of("inventoryItems")?.iter();
        let stock = stock.map(|item| item.as_object().cloned());
        Some(Self {
            offers: of("offerReviews")?.clone(),
            products: of("productOfferReviews")?.clone(),
            stock: stock.collect::<Option<_>>()?,
        })
    }
}

/// Who looks at it.
pub enum Viewer<'a> {
    Guest,
    Seller {
        /// Whether they can be paid, where that could be read.
        payout: Option<Value>,
        path: &'a str,
    },
}

/// `storedPriceCents`
pub fn cents(price: &str) -> Option<i64> {
    let price = js::trim(price);
    let (whole, part) = price.split_once('.').unwrap_or((price, "0"));
    let is_number =
        |digits: &str| !digits.is_empty() && digits.bytes().all(|digit| digit.is_ascii_digit());
    if !is_number(whole) || !is_number(part) {
        return None;
    }
    let (part, rest) = part.split_at(part.len().min(2));
    if rest.bytes().any(|digit| digit != b'0') {
        return None;
    }
    money::cents(&format!("{whole}.{part:0<2}"))
}

/// `aggregateAmount`
pub(crate) fn amount(cents: i128) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// One name and value as `URLSearchParams` writes them.
fn param(name: &str, value: &str) -> String {
    let mut told = format!("{name}=");
    for byte in value.bytes() {
        match byte {
            b' ' => told.push('+'),
            b'*' | b'-' | b'.' | b'_' => told.push(byte.into()),
            _ if byte.is_ascii_alphanumeric() => told.push(byte.into()),
            _ => told.push_str(&format!("%{byte:02X}")),
        }
    }
    told
}

fn optional<'a>(line: &'a Row, column: &str) -> Option<&'a str> {
    line.get(column).and_then(Value::as_str)
}

/// Where a seller goes on with a line: `setupTargets`.
struct Targets {
    setup: String,
    inventory: String,
    recovery: String,
}

impl Targets {
    fn of(line: &Row, is_offer: bool, item: Option<&str>) -> Result<Self, Failed> {
        let card = text(line, "catalog_catalog_item_id")?;
        let mut inventory = vec![param("catalogItemId", card), param("returnTo", USUAL_PATH)];
        let mut listing = vec![match item {
            Some(item) => param("inventoryItemId", item),
            None => param("catalogItemId", card),
        }];
        let price = if is_offer {
            "offer_price_amount"
        } else {
            "minimum_listing_price_amount"
        };
        let price = optional(line, price).and_then(cents);
        if let Some(price) = price.filter(|price| *price > 0) {
            listing.push(param("recommendedPrice", &money::amount(price)));
        }
        let options = &line["selected_options"];
        if options
            .as_array()
            .is_some_and(|options| !options.is_empty())
        {
            let options = param("selectedOptions", &js::stringify(options));
            if item.is_none() {
                listing.push(options.clone());
            }
            inventory.push(options);
        }
        let inventory = format!("/account/inventory?{}", inventory.join("&"));
        let setup = format!("/account/listings/new?{}", listing.join("&"));
        let recovery = if !is_offer && item.is_none() {
            &inventory
        } else {
            &setup
        };
        Ok(Self {
            recovery: recovery.clone(),
            setup,
            inventory,
        })
    }
}

/// How one line stands.
struct Standing {
    is_ready: bool,
    label: &'static str,
    detail: &'static str,
    parameters: Value,
    unmet: Value,
    message: Value,
}

impl Standing {
    fn new(is_ready: bool, label: &'static str, detail: &'static str) -> Self {
        Self {
            is_ready,
            label,
            detail,
            parameters: json!({}),
            unmet: json!([]),
            message: Value::Null,
        }
    }

    fn unproved(evidence: &Value) -> Self {
        let detail = match evidence {
            Value::Null => "evidence-unavailable",
            _ => "evidence-incomplete",
        };
        let mut standing = Self::new(false, "evidence-needs-action", detail);
        if !evidence.is_null() {
            standing.unmet = evidence["coverage"]["unmetCodes"].clone();
        }
        standing
    }

    fn unpriced(is_offer: bool) -> Self {
        if is_offer {
            Self::new(false, "needs-refresh", "offer-terms-need-refresh")
        } else {
            Self::new(false, "needs-action", "choose-sale-action")
        }
    }

    fn told(&self, targets: &Targets) -> Value {
        json!({
            "setupHref": targets.setup,
            "inventoryHref": targets.inventory,
            "recoveryHref": targets.recovery,
            "parameters": self.parameters,
            "unmetEvidenceCodes": self.unmet,
            "message": self.message,
            "ready": self.is_ready,
            "canSubmit": self.is_ready,
            "labelCode": self.label,
            "detailCode": self.detail,
        })
    }
}

fn is_proved(evidence: &Value) -> bool {
    evidence["coverage"]["complete"] == true
}

/// What all lines come to, in cents.
#[derive(Default)]
struct Sums {
    gross: i128,
    listed: i128,
    fees: i128,
    payout: i128,
    is_unquoted: bool,
    /// A price of the line that is looked at cannot be told.
    is_odd: bool,
}

impl Sums {
    fn cents(&mut self, price: &str, quantity: i64) -> i128 {
        let price = cents(price);
        self.is_odd |= price.is_none();
        i128::from(price.unwrap_or(0)) * i128::from(quantity)
    }

    /// A sale by terms that were quoted.
    fn sell(&mut self, terms: &Value, quantity: i64) -> Result<(), Failed> {
        let amount = |name: &str| terms[name].as_str().ok_or_else(unread);
        self.fees += self.cents(amount("marketplace_sales_fee_unit_amount")?, quantity);
        self.payout += self.cents(amount("seller_net_unit_amount")?, quantity);
        Ok(())
    }
}

fn of_line<'a>(reviews: &'a [Value], id: &str) -> Option<&'a Value> {
    reviews.iter().find(|review| review["lineId"] == id)
}

/// A line for an offer.
fn selected(line: &Row, review: Option<&Value>, sums: &mut Sums) -> Result<Standing, Failed> {
    let quantity = whole(line, "quantity")?;
    let terms = review.map(|review| &review["terms"]);
    let terms = terms.filter(|terms| !terms.is_null());
    let standing = match (review, terms) {
        (Some(review), Some(terms)) if review["status"] == "ready" => {
            let evidence = &review["evidence"];
            if is_proved(evidence) {
                let detail = match terms["source_kind"] == STANDARD {
                    true => "public-standard-preview-ready",
                    false => "selected-offer-ready",
                };
                Standing::new(true, "ready", detail)
            } else {
                Standing::unproved(evidence)
            }
        }
        (review, _) => {
            let mut standing = Standing::unpriced(true);
            standing.message = review.map_or(Value::Null, |review| review["message"].clone());
            standing
        }
    };
    let price = optional(line, "offer_price_amount").unwrap_or("0");
    sums.gross += sums.cents(price, quantity);
    match terms {
        Some(terms) => sums.sell(terms, quantity)?,
        None => sums.is_unquoted = true,
    }
    Ok(standing)
}

/// A line for a product, which is sold to offers and listed for the rest.
fn offered(
    line: &Row,
    review: Option<&Value>,
    has_stock: bool,
    sums: &mut Sums,
) -> Result<Standing, Failed> {
    let offers = review.and_then(|review| review["offers"].as_array());
    let offers = offers.map_or(&[][..], Vec::as_slice);
    let is_listed = text(line, "fallback_mode")? == LISTED;
    let price = optional(line, "minimum_listing_price_amount");
    let unproved = offers.iter().find(|offer| !is_proved(&offer["evidence"]));
    let standing = if let Some(offer) = unproved {
        Standing::unproved(&offer["evidence"])
    } else if !offers.is_empty() {
        let mut standing = Standing::new(true, "ready", "smart-match-ready");
        standing.parameters = json!({ "count": offers.len() });
        standing
    } else if has_stock {
        let is_priced = price.and_then(cents).is_some_and(|price| price > 0);
        let detail = match is_listed && is_priced {
            true => "fallback-listing-ready",
            false => "fallback-listing-form-ready",
        };
        Standing::new(true, "ready", detail)
    } else {
        let mut standing = Standing::unpriced(false);
        standing.message = review.map_or(Value::Null, |review| review["message"].clone());
        standing
    };
    sums.is_unquoted |= offers.is_empty();
    let mut left = whole(line, "quantity")?;
    for offer in offers {
        let sold = offer["offer"]["quantity_requested"].as_i64();
        let sold = sold.ok_or_else(unread)?;
        left -= sold;
        sums.sell(&offer["terms"], sold)?;
    }
    if is_listed && left > 0 {
        sums.listed += sums.cents(price.unwrap_or("0"), left);
    }
    Ok(standing)
}

/// `deriveSellListCompositeReview`
pub fn derive(lines: &[Row], review: Reviewed, viewer: Viewer<'_>) -> Result<Value, Failed> {
    let mut sums = Sums::default();
    let mut told = Map::new();
    let mut blocked: Option<String> = None;
    let mut ready = 0;
    let mut quantity = 0;
    for line in lines {
        let id = text(line, "line_id")?;
        let product = text(line, "product_id")?;
        let is_offer = text(line, "line_type")? == SELECTED;
        let mut stock = review.stock.iter();
        let item = stock.find(|item| item.get("product_id").is_some_and(|of| of == product));
        let item = item.filter(|_| !is_offer);
        let item = item.map(|item| text(item, "item_id")).transpose()?;
        let targets = Targets::of(line, is_offer, item)?;
        sums.is_odd = false;
        let mut standing = if is_offer {
            selected(line, of_line(&review.offers, id), &mut sums)?
        } else {
            offered(
                line,
                of_line(&review.products, id),
                item.is_some(),
                &mut sums,
            )?
        };
        if sums.is_odd {
            sums.is_unquoted = true;
            standing = Standing::unpriced(is_offer);
        }
        if standing.is_ready {
            ready += 1;
        } else if blocked.is_none() {
            blocked = Some(targets.recovery.clone());
        }
        quantity += whole(line, "quantity")?;
        told.insert(id.to_owned(), standing.told(&targets));
    }
    let (is_payable, payout, path) = match viewer {
        Viewer::Guest => (true, Value::Null, USUAL_PATH),
        Viewer::Seller { payout, path } => {
            let payout = payout.unwrap_or(Value::Null);
            (payout["status"] == "ready", payout, path)
        }
    };
    let setup = coerce::encode_uri_component(path);
    let setup = format!("/account/payouts/setup?returnTo={setup}");
    let count = lines.len();
    let is_blocked = blocked.is_some();
    let quoted = |cents: i128| (!sums.is_unquoted).then(|| amount(cents));
    let has_choice = |line: &Value| line["offers"].as_array().is_some_and(|all| all.len() > 1);
    let screen = json!({
        "lines": told,
        "lineCount": count,
        "totalQuantity": quantity,
        "readyLineCount": ready,
        "blockedLineCount": count - ready,
        "blockedSubmissionLineCount": count - ready,
        "canContinue": is_payable && !is_blocked && count > 0,
        "payoutIsReady": is_payable,
        "payoutReadiness": payout,
        "payoutSetupHref": setup,
        "recoveryHref": if is_payable { blocked.as_deref().unwrap_or(SEARCH) } else { &setup },
        "recoveryCode": match (is_payable, is_blocked) {
            (false, _) => "set-up-payouts",
            (true, true) => "resolve-items",
            (true, false) => "keep-selling",
        },
        "hasMultipleOffers": review.products.iter().any(has_choice),
        "selectedOfferGross": amount(sums.gross),
        "futureListingGross": amount(sums.listed),
        "estimatedSalesFees": quoted(sums.fees),
        "expectedSellerPayout": quoted(sums.payout),
    });
    Ok(json!({
        "offerReviews": review.offers,
        "productOfferReviews": review.products,
        "inventoryItems": review.stock,
        "screen": screen,
    }))
}

#[cfg(test)]
mod tests;
