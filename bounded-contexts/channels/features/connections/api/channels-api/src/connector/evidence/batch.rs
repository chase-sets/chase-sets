//! What was asked of an extension, and its answer as it is sent: one text, which has to be the one JSON of these members
//! in this order. `contracts/tcgplayer-market-observations/index.ts`.

use crate::{connector::skus::whole, iso, millis, safe};
use chase_sets_projection_runner::{js, time};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// `HISTORY_ROW_CAP` and `HISTORY_BUCKET_CAP`
pub const HISTORIES: i64 = 250;
pub const BUCKETS: usize = 53;
/// Of what was asked for.
pub const PRODUCTS: usize = 5;
pub const SKUS: usize = 250;
/// `Number.MAX_SAFE_INTEGER`, and the largest `integer` of the database.
const MOST: i64 = 9_007_199_254_740_991;
pub const LARGEST_PRODUCT: i64 = 2_147_483_647;
/// `sellerMarketEvidenceLimits.saleQuantity`
pub const MOST_SOLD: i64 = 100_000;
/// `salesShownSignedOut`
pub const SHOWN_SIGNED_OUT: i64 = 5;

const REQUEST: [&str; 6] = [
    "contractVersion",
    "requestId",
    "phase",
    "issuedAt",
    "products",
    "posture",
];
const ASKED: [&str; 3] = ["productId", "skuIds", "skuTargetCount"];
const POSTURE: [&str; 14] = [
    "salesOffset",
    "salesLimit",
    "salesPageSize",
    "salesPageBudget",
    "salesConditions",
    "salesLanguages",
    "salesVariants",
    "salesListingType",
    "listingsVerifiedOnly",
    "listingsPageSize",
    "listingsPageBudget",
    "listingsDeliveredCeiling",
    "historyRange",
    "timeoutMs",
];
const BATCH: [&str; 5] = [
    "contractVersion",
    "requestId",
    "phase",
    "posture",
    "products",
];
const PRODUCT: [&str; 4] = ["productId", "sales", "listings", "history"];
const SALES: [&str; 15] = [
    "status",
    "httpStatusClass",
    "credentialsMode",
    "requestedAt",
    "responseObservedAt",
    "rejectedRows",
    "rows",
    "coverage",
    "pagesFetched",
    "returnedCount",
    "firstReportedTotal",
    "lastReportedTotal",
    "firstResultCount",
    "lastResultCount",
    "lastNextPage",
];
const LISTINGS: [&str; 11] = [
    "status",
    "httpStatusClass",
    "credentialsMode",
    "requestedAt",
    "responseObservedAt",
    "rejectedRows",
    "rows",
    "coverage",
    "pagesFetched",
    "returnedCount",
    "reportedTotal",
];
const HISTORY: [&str; 10] = [
    "status",
    "httpStatusClass",
    "credentialsMode",
    "requestedAt",
    "responseObservedAt",
    "rejectedRows",
    "rows",
    "coverage",
    "resultCount",
    "bucketCount",
];
const SALE: [&str; 8] = [
    "condition",
    "variant",
    "language",
    "listingType",
    "quantity",
    "purchasePrice",
    "shippingPrice",
    "orderDate",
];
const LISTING: [&str; 6] = [
    "sellerOrdinal",
    "condition",
    "printing",
    "language",
    "price",
    "sellerShippingPrice",
];
const SKU: [&str; 5] = ["skuId", "variant", "language", "condition", "buckets"];
const BUCKET: [&str; 8] = [
    "bucketStartDate",
    "marketPrice",
    "quantitySold",
    "transactionCount",
    "lowSalePrice",
    "lowSalePriceWithShipping",
    "highSalePrice",
    "highSalePriceWithShipping",
];
const SALES_COVER: [&str; 5] = [
    "complete",
    "request-cap-truncated",
    "page-budget-truncated",
    "inconsistent",
    "unknown",
];
const LISTINGS_COVER: [&str; 5] = [
    "complete",
    "ceiling-truncated",
    "page-budget-truncated",
    "inconsistent",
    "unknown",
];
const HISTORY_COVER: [&str; 3] = ["observed", "inconsistent", "unknown"];

/// A card that was asked for, with the SKUs its history may be of.
#[derive(Debug, Eq, PartialEq)]
struct Card {
    id: i64,
    skus: Vec<i64>,
}

/// `TcgplayerMarketObservationRequest`, of a seller's sales and listings.
#[derive(Debug, Eq, PartialEq)]
pub struct Request {
    id: String,
    /// When it was made, as it says so and as a number.
    pub issued: String,
    pub issued_at: i64,
    cards: Vec<Card>,
    /// How it was to be read, as an answer repeats it.
    posture: String,
    /// The most pages of sales.
    pub sales_pages: i64,
    sales: i64,
    listings_pages: i64,
    listings: i64,
}

impl Request {
    /// `parseTcgplayerMarketObservationRequest`. One of prices alone is never made for a seller.
    pub fn of(value: &Value) -> Option<Self> {
        let asked = with(value, &REQUEST)?;
        let id = asked["requestId"].as_str().filter(|id| is_uuid(id))?;
        let issued = asked["issuedAt"].as_str()?;
        let is_one = is_number(&asked["contractVersion"], 1) && asked["phase"] == "secondary";
        let cards = asked["products"].as_array()?;
        let cards: Vec<_> = cards.iter().map(Card::of).collect::<Option<_>>()?;
        let ids: Vec<_> = cards.iter().map(|card| card.id).collect();
        if !is_one || !(1..=PRODUCTS).contains(&cards.len()) || !ascends(&ids) {
            return None;
        }
        let posture = with(&asked["posture"], &POSTURE)?;
        let numbers = |name: &str| {
            let numbers = posture[name].as_array()?;
            let numbers: Vec<_> = numbers
                .iter()
                .map(|number| within(number, 0, MOST))
                .collect::<Option<_>>()?;
            ascends(&numbers).then_some(())
        };
        numbers("salesConditions")?;
        numbers("salesLanguages")?;
        numbers("salesVariants")?;
        let kinds = ["ListingWithoutPhotos", "ListingWithPhotos", "All"];
        let kind = posture["salesListingType"].as_str()?;
        let is_known = is_number(&posture["salesOffset"], 0)
            && kinds.contains(&kind)
            && posture["listingsVerifiedOnly"].is_boolean()
            && posture["historyRange"] == "annual";
        money(&posture["listingsDeliveredCeiling"])?;
        within(&posture["timeoutMs"], 1, 120_000)?;
        let limit = within(&posture["salesLimit"], 1, 10_000)?;
        let size = within(&posture["salesPageSize"], 1, 250)?;
        let sales_pages = within(&posture["salesPageBudget"], 1, 100)?;
        let shown = within(&posture["listingsPageSize"], 1, 250)?;
        let listings_pages = within(&posture["listingsPageBudget"], 1, 100)?;
        let posture: Map<String, Value> = POSTURE
            .iter()
            .map(|name| ((*name).to_owned(), posture[*name].clone()))
            .collect();
        is_known.then_some(())?;
        Some(Self {
            id: id.to_owned(),
            issued: issued.to_owned(),
            issued_at: instant(issued)?,
            cards,
            posture: js::stringify(&posture.into()),
            sales_pages,
            sales: limit.min(size * sales_pages),
            listings_pages,
            listings: shown * listings_pages,
        })
    }
}

impl Card {
    fn of(value: &Value) -> Option<Self> {
        let asked = with(value, &ASKED)?;
        let skus = asked["skuIds"].as_array()?;
        let skus: Vec<_> = skus
            .iter()
            .map(|sku| within(sku, 1, MOST))
            .collect::<Option<_>>()?;
        let count = i64::try_from(skus.len()).ok()?;
        within(&asked["skuTargetCount"], count, MOST)?;
        let is_some = (1..=SKUS).contains(&skus.len()) && ascends(&skus);
        is_some.then_some(())?;
        Some(Self {
            id: within(&asked["productId"], 1, LARGEST_PRODUCT)?,
            skus,
        })
    }
}

/// One sale, as it is told on.
#[derive(Clone, Debug, PartialEq)]
pub struct Sale {
    pub at: i64,
    pub told: Value,
}

/// What came of reading the sales or the listings of a card, but for its rows.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Endpoint {
    pub status: String,
    pub coverage: String,
    asked: Option<i64>,
    pub seen: Option<i64>,
    /// Rows that could not be read.
    pub refused: i64,
    pub pages: i64,
    returned: i64,
    reported: Option<i64>,
    rows: i64,
}

/// `SecondaryProduct`
#[derive(Clone, Debug, PartialEq)]
pub struct Product {
    pub id: i64,
    pub sales: Endpoint,
    pub sold: Vec<Sale>,
    pub listings: Endpoint,
    /// The listings, as they are told on.
    pub listed: Vec<Value>,
    history: Endpoint,
}

/// The cards of an answer in the order they were asked for (`parseTcgplayerMarketObservationBatch`), all numbers of which
/// fit where they are kept (`assertSellerMarketEvidenceBounds`).
pub fn products(text: &str, value: &Value, asked: &Request) -> Option<Vec<Product>> {
    let batch = just(value, &BATCH)?;
    let is_its = is_number(&batch["contractVersion"], 1)
        && batch["requestId"] == *asked.id
        && batch["phase"] == "secondary"
        && js::stringify(&batch["posture"]) == asked.posture;
    let sent = batch["products"].as_array()?;
    if !is_its || sent.len() != asked.cards.len() || js::stringify(value) != text {
        return None;
    }
    let each = sent.iter().zip(&asked.cards);
    each.map(|(sent, card)| Product::of(sent, card, asked))
        .collect()
}

/// Whether a card sold in a year that only JavaScript reads.
pub fn is_early(value: &Value) -> bool {
    let products = value.get("products").and_then(Value::as_array);
    let sales = products.into_iter().flatten().filter_map(|product| {
        let rows = product.pointer("/sales/rows")?;
        rows.as_array()
    });
    sales.flatten().any(|sale| {
        let at = sale.get("orderDate").and_then(Value::as_str);
        at.is_some_and(|at| at.starts_with('0'))
    })
}

impl Product {
    fn of(value: &Value, card: &Card, asked: &Request) -> Option<Self> {
        let sent = just(value, &PRODUCT)?;
        is_number(&sent["productId"], card.id).then_some(())?;
        let (sales, rows) = Endpoint::of(&sent["sales"], &SALES, &SALES_COVER, asked.sales)?;
        let sold = rows.iter().map(sale).collect::<Option<_>>()?;
        let (listings, rows) = Endpoint::of(
            &sent["listings"],
            &LISTINGS,
            &LISTINGS_COVER,
            asked.listings,
        )?;
        let mut sellers = 0;
        let listed = rows
            .iter()
            .map(|row| listing(row, &mut sellers))
            .collect::<Option<_>>()?;
        if sales.pages > asked.sales_pages || listings.pages > asked.listings_pages {
            return None;
        }
        let (history, rows) = Endpoint::of(&sent["history"], &HISTORY, &HISTORY_COVER, HISTORIES)?;
        let skus: Vec<_> = rows
            .iter()
            .map(|row| history_of(row, &card.skus))
            .collect::<Option<_>>()?;
        let each: HashSet<_> = skus.iter().collect();
        (each.len() == skus.len()).then_some(())?;
        Some(Self {
            id: card.id,
            sales,
            sold,
            listings,
            listed,
            history,
        })
    }

    /// When it was asked, and when it was answered.
    pub fn times(&self) -> impl Iterator<Item = i64> + '_ {
        let each = [&self.sales, &self.listings, &self.history];
        each.into_iter()
            .flat_map(|of| [of.asked, of.seen])
            .flatten()
    }

    pub fn last_seen(&self) -> Option<i64> {
        let each = [&self.sales, &self.listings, &self.history];
        each.into_iter().filter_map(|of| of.seen).max()
    }

    /// `sellerMarketEvidenceCoverageReconciles`: what is said to be all is as much as TCGplayer said there is. The seller's
    /// own listings are taken out after they were read, so there may be fewer of those.
    pub fn adds_up(&self) -> bool {
        let is_all = |of: &Endpoint| of.reported.is_none_or(|reported| reported == of.returned);
        let (sales, listings) = (&self.sales, &self.listings);
        let read = |of: &Endpoint| of.rows + of.refused;
        (sales.coverage != "complete" || sales.returned == read(sales) && is_all(sales))
            && (listings.coverage != "complete"
                || listings.returned >= read(listings) && is_all(listings))
    }

    /// `salesMayBeSignedOutView`: whoever is not signed in may be shown five sales as if these were all.
    pub fn may_be_signed_out(&self) -> bool {
        let sales = &self.sales;
        sales.status == "observed"
            && sales.coverage == "complete"
            && sales.returned == SHOWN_SIGNED_OUT
    }

    /// `marketProductRead`
    pub fn is_read(&self) -> bool {
        self.sales.is_read() && self.listings.is_read()
    }
}

impl Endpoint {
    fn of<'v>(
        value: &'v Value,
        names: &[&str],
        covers: &[&str],
        most: i64,
    ) -> Option<(Self, &'v [Value])> {
        let sent = just(value, names)?;
        let word = |name: &str, words: &[&str]| {
            let word = sent[name].as_str()?;
            words.contains(&word).then(|| word.to_owned())
        };
        let at = |name: &str| match &sent[name] {
            Value::Null => Some(None),
            at => instant(at.as_str()?).map(Some),
        };
        let number = |name: &str, most: i64| match sent.get(name) {
            None | Some(Value::Null) => Some(None),
            Some(number) => within(number, 0, most).map(Some),
        };
        let status = word("status", &["observed", "unavailable", "not-requested"])?;
        let failed = word("httpStatusClass", &["none", "4xx", "5xx", "other"])? != "none";
        let has_mode = match &sent["credentialsMode"] {
            Value::Null => false,
            mode => ["omit", "include"]
                .contains(&mode.as_str()?)
                .then_some(true)?,
        };
        let (asked, seen) = (at("requestedAt")?, at("responseObservedAt")?);
        let is_possible = match &*status {
            "observed" => !failed && has_mode && asked.is_some() && seen >= asked,
            "unavailable" => failed && has_mode && asked.is_some() && seen.is_none(),
            _ => !failed && !has_mode && asked.is_none() && seen.is_none(),
        };
        let rows = sent["rows"].as_array()?;
        let read = Self {
            coverage: word("coverage", covers)?,
            asked,
            seen,
            refused: within(&sent["rejectedRows"], 0, most)?,
            pages: number("pagesFetched", MOST)?.unwrap_or(0),
            returned: number("returnedCount", most)?.unwrap_or(0),
            reported: None,
            rows: i64::try_from(rows.len()).ok()?,
            status,
        };
        // None of these may be missing, and only what TCGplayer itself says may be null.
        let counts = [
            "pagesFetched",
            "returnedCount",
            "resultCount",
            "bucketCount",
        ];
        let has_counts = counts
            .iter()
            .all(|name| sent.get(*name).is_none_or(|count| !count.is_null()));
        let mut others = vec![
            number("resultCount", HISTORIES)?.unwrap_or(0),
            number("bucketCount", HISTORIES * BUCKETS as i64)?.unwrap_or(0),
        ];
        let mut is_silent = true;
        for name in [
            "firstReportedTotal",
            "firstResultCount",
            "lastResultCount",
            "lastReportedTotal",
            "reportedTotal",
        ] {
            is_silent &= number(name, MOST)?.is_none();
        }
        if let Some(next) = sent.get("lastNextPage").filter(|next| !next.is_null()) {
            ["Yes", ""].contains(&next.as_str()?).then_some(())?;
            is_silent = false;
        }
        let reported = match sent.get("lastReportedTotal") {
            None => number("reportedTotal", MOST)?,
            Some(_) => number("lastReportedTotal", MOST)?,
        };
        others.extend([read.refused, read.rows, read.pages, read.returned]);
        let is_nothing =
            is_silent && read.coverage == "unknown" && others.iter().all(|count| *count == 0);
        let is_right = is_possible
            && has_counts
            && read.rows <= most
            && (read.status == "observed" || is_nothing);
        is_right.then_some((Self { reported, ..read }, rows))
    }

    fn is_read(&self) -> bool {
        self.status == "observed" && !["unknown", "inconsistent"].contains(&&*self.coverage)
    }

    /// `publishedCoverage`. With a row that could not be read, neither how many sold nor who sells up to a price is known.
    pub fn told(&self) -> &str {
        match &*self.coverage {
            coverage if self.refused == 0 || coverage == "inconsistent" => coverage,
            _ => "unknown",
        }
    }

    /// Whether it says all it can of a card: none of its rows could not be read.
    pub fn is_sound(&self) -> bool {
        self.is_read() && self.refused == 0
    }
}

fn sale(value: &Value) -> Option<Sale> {
    let sale = just(value, &SALE)?;
    for name in ["condition", "variant", "language", "listingType"] {
        label(&sale[name])?;
    }
    within(&sale["quantity"], 0, MOST_SOLD)?;
    money(&sale["purchasePrice"])?;
    money(&sale["shippingPrice"])?;
    Some(Sale {
        at: instant(sale["orderDate"].as_str()?)?,
        told: json!({
            "condition": sale["condition"],
            "variant": sale["variant"],
            "language": sale["language"],
            "listingType": sale["listingType"],
            "quantity": sale["quantity"],
            "unitPriceAmount": sale["purchasePrice"],
            "shippingAmount": sale["shippingPrice"],
            "soldAt": sale["orderDate"],
        }),
    })
}

/// Sellers have numbers in the order they were met, and not their names.
fn listing(value: &Value, sellers: &mut i64) -> Option<Value> {
    let listing = just(value, &LISTING)?;
    let seller = within(&listing["sellerOrdinal"], 1, *sellers + 1)?;
    *sellers = seller.max(*sellers);
    for name in ["condition", "printing", "language"] {
        label(&listing[name])?;
    }
    let cents = money(&listing["price"])? + money(&listing["sellerShippingPrice"])?;
    Some(json!({
        "sellerOrdinal": seller,
        "condition": listing["condition"],
        "printing": listing["printing"],
        "language": listing["language"],
        "deliveredAmount": format!("{}.{:02}", cents / 100, cents % 100),
    }))
}

/// What a SKU sold for over a year, which is never asked for and not kept. The SKU is told.
fn history_of(value: &Value, skus: &[i64]) -> Option<i64> {
    let row = just(value, &SKU)?;
    let sku = within(&row["skuId"], 1, MOST).filter(|sku| skus.contains(sku))?;
    for name in ["variant", "language", "condition"] {
        label(&row[name])?;
    }
    let buckets = row["buckets"].as_array()?;
    (buckets.len() <= BUCKETS).then_some(())?;
    let mut before = "";
    for bucket in buckets {
        let bucket = just(bucket, &BUCKET)?;
        let day = bucket["bucketStartDate"]
            .as_str()
            .filter(|day| is_day(day))?;
        (day > before).then_some(())?;
        before = day;
        within(&bucket["quantitySold"], 0, MOST)?;
        within(&bucket["transactionCount"], 1, MOST)?;
        for name in [
            "marketPrice",
            "lowSalePrice",
            "lowSalePriceWithShipping",
            "highSalePrice",
            "highSalePriceWithShipping",
        ] {
            let price = &bucket[name];
            (price.is_null() || money(price).is_some()).then_some(())?;
        }
    }
    Some(sku)
}

/// An object with these members and no others.
fn with<'v>(value: &'v Value, names: &[&str]) -> Option<&'v Map<String, Value>> {
    let fields = value.as_object()?;
    let is_it = fields.len() == names.len() && names.iter().all(|name| fields.contains_key(*name));
    is_it.then_some(fields)
}

/// The same, with the members in this order.
fn just<'v>(value: &'v Value, names: &[&str]) -> Option<&'v Map<String, Value>> {
    let fields = value.as_object()?;
    fields.keys().eq(names.iter()).then_some(fields)
}

fn is_number(value: &Value, is: i64) -> bool {
    value.as_f64().and_then(safe) == Some(is)
}

fn within(value: &Value, least: i64, most: i64) -> Option<i64> {
    whole(value).filter(|number| (least..=most).contains(number))
}

fn ascends(numbers: &[i64]) -> bool {
    numbers.windows(2).all(|pair| pair[0] < pair[1])
}

/// `/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/`
fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// `/^[A-Za-z0-9 ()'&,./+-]{1,64}$/`, and `isMarketLabel`
pub fn is_label(text: &str) -> bool {
    let is_plain = |byte: u8| byte.is_ascii_alphanumeric() || b" ()'&,./+-".contains(&byte);
    (1..=64).contains(&text.len()) && text.bytes().all(is_plain)
}

fn label(value: &Value) -> Option<()> {
    value.as_str().filter(|text| is_label(text)).map(drop)
}

/// The cents of `/^\d{1,7}\.\d{2}$/`.
fn money(value: &Value) -> Option<i64> {
    let (dollars, cents) = value.as_str()?.split_once('.')?;
    let is_digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let is_money = (1..=7).contains(&dollars.len())
        && cents.len() == 2
        && is_digits(dollars)
        && is_digits(cents);
    is_money.then_some(())?;
    Some(dollars.parse::<i64>().ok()? * 100 + cents.parse::<i64>().ok()?)
}

/// A time as `toISOString` writes it.
pub fn instant(text: &str) -> Option<i64> {
    let at = millis(text).ok()?;
    iso(at).is_ok_and(|written| written == text).then_some(at)
}

/// `/^\d{4}-\d\d-\d\d$/`, of a day there is.
fn is_day(text: &str) -> bool {
    let number = |from: usize, to: usize| text.get(from..to)?.parse::<i64>().ok();
    let is_written = text.len() == 10
        && text.bytes().enumerate().all(|(at, byte)| match at {
            4 | 7 => byte == b'-',
            _ => byte.is_ascii_digit(),
        });
    let day = || Some((number(0, 4)?, number(5, 7)?, number(8, 10)?));
    is_written
        && day().is_some_and(|(year, month, day)| {
            (1..=12).contains(&month) && (1..=time::days_in_month(year, month)).contains(&day)
        })
}
