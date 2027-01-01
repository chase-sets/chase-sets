//! What agents that shop read of the catalog: `discovery/support/ucp-support/catalog.ts`. Which agent
//! asks, and whether it may, is the host's to know.

mod addresses;
mod prices;
mod shopping;
mod shown;
mod tools;

use crate::{
    NAME, budget, items, meaning,
    routes::{collation, may},
    searching::Searching,
};
pub use addresses::{Addresses, PICTURES};
pub use tools::TOOLS;

use chase_sets_agent_documents_api::envelope::{Message, error, success};
use chase_sets_api_mounts::{
    Failed, Hosted, Setting, coerce,
    rows::{self, Bind},
};
use chase_sets_discovery_search_request::{AgentSearch, ItemSearch};
use chase_sets_event_store::{Pool, Trace};
use chase_sets_projection_runner::js;
use discovery_seller_overlay::collation::EnglishOfferCollation;
use futures_util::{StreamExt, TryStreamExt, stream};
use prices::{Bounds, Presentment, bound, currency, decimal};
use serde_json::{Map, Value, json};
use std::sync::Arc;

/// A Listing, if anybody may buy it, and how many of it: `getDiscoveryPublicListingById`.
const LISTING: &str = "SELECT listing.listing_id, listing.catalog_catalog_item_id, listing.product_id, \
        listing.selected_options, stock.visible_quantity \
    FROM discovery_market_listings AS listing \
    JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id \
    CROSS JOIN LATERAL (SELECT LEAST(listing.quantity_cap, GREATEST( \
        COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0), \
        0)) AS visible_quantity) AS stock \
    WHERE listing.listing_id = $1 AND listing.status = 'active' AND account.status = 'active' \
        AND listing.price_currency_code IS NOT NULL AND listing.listing_stream_version > 0 \
        AND account.seller_listing_availability_status = 'available' \
        AND listing.product_measure_snapshot IS NOT NULL AND stock.visible_quantity > 0";

const NOT_APPLIED: &str = "Price filter was not applied where its currency was absent or unsupported, or where a product is not priced only in that currency.";
const OMITTED: &str = "Some listings for this product were omitted because their price could not be presented in this product's currency.";
const NOT_FOUND: &str = "The requested product was not found.";

/// As many items as one answer tells.
const MOST: usize = 20;
/// Items read at once for one request, so that it leaves connections to others.
const AT_ONCE: usize = 4;

/// What [`AgentCatalog`] reads of the environment.
pub const SETTINGS: &[Setting] = &[
    may(PICTURES[0]),
    may(PICTURES[1]),
    may(meaning::RESCUE),
    may(meaning::KEY),
    may(meaning::MODEL),
    may(meaning::MOST),
    may(meaning::LIFE),
    may(meaning::LIMIT),
    may(meaning::STAND_IN),
    may(budget::MOST),
    may(budget::WINDOW),
    may(budget::DISABLED),
    may(budget::ALL_DISABLED),
];

pub struct AgentCatalog {
    db: Pool,
    collation: Arc<EnglishOfferCollation>,
    searching: Arc<Searching>,
    pictures: [Option<String>; 2],
}

impl AgentCatalog {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            collation: collation(hosted),
            searching: Searching::shared(hosted),
            pictures: PICTURES.map(|name| hosted.setting(name).map(str::to_owned)),
        }
    }

    /// `search_catalog`. `own` is the origin the caller used.
    pub async fn search(
        &self,
        asked: &Value,
        own: &str,
        trace: Option<&Trace>,
    ) -> Result<Value, Failed> {
        let addresses = &Addresses::new(own, &self.pictures);
        let (filters, paging) = (&asked["filters"], &asked["pagination"]);
        let asked_in = currency(&asked["context"]["currency"]);
        let [least, most] = ["min", "max"].map(|name| bound(&filters["price"][name]));
        let mut warnings = Vec::new();
        if asked_in.is_none() && (least.is_some() || most.is_some()) {
            warnings.push(Message::warning("price_filter_ignored", NOT_APPLIED));
        }
        let price = |bound: Option<u64>| Some(decimal(bound?, asked_in?));
        let categories = filters["categories"].as_array().into_iter().flatten();
        let search = AgentSearch {
            search: text(&asked["query"]),
            categories: categories
                .filter_map(|category| category.as_str().map(str::to_owned))
                .collect(),
            tag: text(&filters["tag"]),
            blueprint_id: text(&filters["blueprintId"]),
            language: text(&filters["language"]),
            price_min: price(least),
            price_max: price(most),
            price_currency: asked_in.map(|currency| currency.code.into()),
            limit: limit(&paging["limit"]),
            cursor: text(&paging["cursor"]),
            ..AgentSearch::default()
        };
        let search = || ItemSearch::from_agent(search);
        let mut found = self.searching.find(&self.db, search, trace).await?;
        let (cursor, total) = (found.next_cursor().map(str::to_owned), found.total());
        let rows = found.take_items().into_iter().take(MOST);
        let ids = rows.filter_map(|row| row.get("catalog_item_id")?.as_str().map(str::to_owned));
        let ids: Vec<String> = ids.collect();
        let count = ids.len();
        // An item that has gone from the pages since, or has nothing to be sold at, is left out.
        let items = self.each(ids, |item| {
            let item = item?;
            let told = Presentment::of(listings(&item), asked_in)?;
            let product = product(&item, &told, usize::MAX, addresses);
            Some((product, told.currency, told.omits))
        });
        let items: Vec<_> = items.await?.into_iter().flatten().collect();
        let is_whole = items.len() == count;
        let mut products = Vec::with_capacity(items.len());
        for (product, told_in, omits) in items {
            let at = format!("$.products[{}]", products.len());
            if omits {
                let warning = Message::warning("listings_omitted_currency", OMITTED);
                warnings.push(warning.at(at.clone()));
            }
            if let Some(asked) = asked_in.filter(|asked| asked.code != told_in) {
                let words = format!("This product is priced in {told_in}, not {}.", asked.code);
                warnings.push(Message::warning("currency_mismatch", words).at(at));
            }
            products.push(product);
        }
        let mut page = json!({ "has_next_page": cursor.is_some() });
        if let Some(cursor) = cursor {
            page["cursor"] = cursor.into();
        }
        if let Some(total) = total.filter(|_| is_whole) {
            page["total_count"] =
                chase_sets_api_mounts::rows::whole(total).map_or_else(|| total.into(), Value::from);
        }
        Ok(success(
            fields([("products", products.into()), ("pagination", page)]),
            warnings,
        ))
    }

    /// `lookup_catalog`
    pub async fn look_up(&self, asked: &Value, own: &str) -> Result<Value, Failed> {
        let addresses = &Addresses::new(own, &self.pictures);
        let asked_in = currency(&asked["context"]["currency"]);
        let bounds = Bounds::of(&asked["filters"]["price"], asked_in);
        let mut ids = ids(asked);
        ids.truncate(MOST);
        let found = self.each(ids.clone(), |item| {
            let item = item?;
            let id = item["catalog_item_id"].as_str()?.to_owned();
            let told = Presentment::of(listings(&item), asked_in);
            let told = told.and_then(|told| told.within(bounds));
            let told = told.map(|(told, is_ignored)| {
                let product = product(&item, &told, 1, addresses);
                (product, told.omits, is_ignored)
            });
            Some((id, told))
        });
        // An item is told once, with every id that names it.
        let mut items: Vec<(String, Vec<String>, _)> = Vec::new();
        for (asked_as, found) in ids.into_iter().zip(found.await?) {
            let Some((id, told)) = found else { continue };
            match items.iter_mut().find(|(known, ..)| *known == id) {
                Some((_, names, _)) if names.contains(&asked_as) => {}
                Some((_, names, _)) => names.push(asked_as),
                None => items.push((id, vec![asked_as], told)),
            }
        }
        let (mut products, mut warnings) = (Vec::new(), Vec::new());
        for (_, names, told) in items {
            let Some((mut product, omits, is_ignored)) = told else {
                continue;
            };
            let names = names.into_iter();
            let names = names.map(|id| json!({ "id": id, "match": "featured" }));
            product["variants"][0]["inputs"] = names.collect();
            let at = format!("$.products[{}]", products.len());
            if omits {
                let warning = Message::warning("listings_omitted_currency", OMITTED);
                warnings.push(warning.at(at.clone()));
            }
            if is_ignored {
                warnings.push(Message::warning("price_filter_ignored", NOT_APPLIED).at(at));
            }
            products.push(product);
        }
        Ok(success(fields([("products", products.into())]), warnings))
    }

    /// `get_product`
    pub async fn product(&self, asked: &Value, own: &str) -> Result<Value, Failed> {
        let addresses = &Addresses::new(own, &self.pictures);
        let none = || error(Message::error("product_not_found", NOT_FOUND).at("$.product"));
        let id = text(&asked["id"]).or_else(|| ids(asked).into_iter().next());
        let Some(id) = id else { return Ok(none()) };
        let Some(item) = items::read(&self.db, &self.collation, &id).await? else {
            return Ok(none());
        };
        let asked_in = currency(&asked["context"]["currency"]);
        let bounds = Bounds::of(&asked["filters"]["price"], asked_in);
        let told = Presentment::of(listings(&item), asked_in);
        let Some((told, is_ignored)) = told.and_then(|told| told.within(bounds)) else {
            return Ok(none());
        };
        let mut warnings = Vec::new();
        if is_ignored {
            warnings.push(Message::warning("price_filter_ignored", NOT_APPLIED));
        }
        if told.omits {
            let warning = Message::warning("listings_omitted_currency", OMITTED);
            warnings.push(warning.at("$.product"));
        }
        let product = product(&item, &told, usize::MAX, addresses);
        Ok(success(fields([("product", product)]), warnings))
    }

    /// What a checkout has to know of a Listing: `getPublicListingById`. None for one nobody may buy.
    pub async fn listing(&self, id: &str) -> Result<Option<Map<String, Value>>, Failed> {
        let found = rows::all(&self.db, LISTING, &[Bind::Text(id)]).await?;
        Ok(found.into_iter().next())
    }

    /// What `tell` makes of the page of each item, in the order they are named. A page goes before many
    /// others are read.
    async fn each<T>(
        &self,
        ids: Vec<String>,
        mut tell: impl FnMut(Option<Value>) -> Option<T>,
    ) -> Result<Vec<Option<T>>, Failed> {
        let pages = ids.into_iter().map(|id| {
            let (db, collation) = (self.db.clone(), self.collation.clone());
            async move { items::read(&db, &collation, &id).await }
        });
        let mut pages = stream::iter(pages).buffered(AT_ONCE);
        let mut told = Vec::new();
        while let Some(page) = pages.try_next().await? {
            told.push(tell(page));
        }
        Ok(told)
    }
}

fn fields<const N: usize>(fields: [(&str, Value); N]) -> Map<String, Value> {
    let named = fields.map(|(name, value)| (name.to_owned(), value));
    named.into_iter().collect()
}

fn listings(item: &Value) -> &[Value] {
    item["market_listings"]
        .as_array()
        .map_or(&[], Vec::as_slice)
}

/// `readString`
fn text(value: &Value) -> Option<String> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then(|| text.to_owned())
}

/// `readIds`
fn ids(asked: &Value) -> Vec<String> {
    let Some(ids) = asked["ids"].as_array() else {
        return text(&asked["id"]).into_iter().collect();
    };
    let ids = ids.iter().filter_map(Value::as_str);
    let ids = ids.filter(|id| !js::trim(id).is_empty());
    ids.map(str::to_owned).collect()
}

/// `clampLimit(readNumber(..))`
fn limit(value: &Value) -> f64 {
    let asked = match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) if !js::trim(text).is_empty() => Some(coerce::number_of(text)),
        _ => None,
    };
    let most = MOST as f64;
    let asked = asked.filter(|asked| asked.is_finite());
    asked.map_or(most, |asked| asked.trunc().clamp(1.0, most))
}

/// `catalogUcpProduct`, with as many of its listings as `most`.
fn product(item: &Value, told: &Presentment<'_>, most: usize, addresses: &Addresses) -> Value {
    let named = |name: &str| item[name].as_str().unwrap_or_default();
    let price = |minor: u64| json!({ "currency": told.currency, "amount": minor });
    let variants = told.listings.iter().take(most).map(|priced| {
        let listing = priced.listing;
        let or = |value: &Value, other: Value| {
            if value.is_null() {
                other
            } else {
                value.clone()
            }
        };
        let summary = &listing["product_summary"];
        let mut variant = fields([
            ("id", listing["listing_id"].clone()),
            (
                "title",
                or(&listing["item_title"], or(summary, item["title"].clone())),
            ),
            (
                "description",
                json!({ "plain": or(summary, item["description"].clone()) }),
            ),
        ]);
        let slug = listing["listing_slug"].as_str().unwrap_or_default();
        if let Some(url) = addresses.of(&format!("/listings/{slug}")) {
            variant.insert("url".into(), url.into());
        }
        variant.insert("price".into(), price(priced.minor));
        let ours = json!({
            "catalog_item_id": item["catalog_item_id"],
            "slug": item["slug"],
            "listing_id": listing["listing_id"],
            "listing_slug": listing["listing_slug"],
            "product_id": listing["product_id"],
        });
        variant.insert("extensions".into(), json!({ "chase_sets": ours }));
        Value::Object(variant)
    });
    let variants: Vec<Value> = variants.collect();
    let mut product = fields([
        ("id", item["catalog_item_id"].clone()),
        ("title", item["title"].clone()),
        ("description", json!({ "plain": item["description"] })),
    ]);
    if let Some(url) = addresses.of(&format!("/items/{}", named("slug"))) {
        product.insert("url".into(), url.into());
    }
    let pictures = addresses.pictures(item);
    if !pictures.is_empty() {
        let media = pictures.iter();
        let media = media.map(|url| json!({ "type": "image", "url": url }));
        product.insert("media".into(), media.collect());
    }
    let [lowest, highest] = told.range();
    let range = json!({ "min": price(lowest), "max": price(highest) });
    product.insert("price_range".into(), range);
    product.insert("variants".into(), variants.into());
    let ours = json!({
        "catalog_item_id": item["catalog_item_id"],
        "slug": item["slug"],
        "listing_count": told.listings.len(),
        "omitted_listings": told.omits,
    });
    product.insert("extensions".into(), json!({ "chase_sets": ours }));
    product.into()
}
