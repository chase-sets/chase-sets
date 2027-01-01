//! What agents call of the catalog at `/mcp`: `discovery/support/item-support/mcp.ts`. It is what the
//! shop's own search and item pages tell.

use super::{AgentCatalog, addresses::Addresses, shown};
use crate::{
    NAME, items,
    routes::{FEED_ROWS, ITEM, ITEMS, MAINTAIN, REFRESH, SYNC, SYNC_JOB},
    searching,
    shopping_jobs::Work,
};
use chase_sets_api_mounts::{
    Failed,
    agent_tools::{NotWhole, Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_discovery_search_request::{AgentSearch, ItemSearch, MarketActivity, Status};
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const SEARCH: &str = "discovery.search-market";
const DETAIL: &str = "discovery.get-item-detail";
const FEED: &str = "discovery.get-chatgpt-product-feed";
const RESOURCE: &str = "chase-sets://discovery/items/{itemSlug}";
/// Operators' own.
const JOB: &str = "discovery.get-google-shopping-sync-job";
const ROWS: &str = "discovery.list-google-shopping-feed-rows";
const FULL: &str = "discovery.enqueue-google-shopping-dry-run-full-sync";
const DIAGNOSTICS: &str = "discovery.enqueue-google-shopping-diagnostics-refresh";
const MAINTENANCE: &str = "discovery.enqueue-google-shopping-dry-run-maintenance-sync";

const NOT_FOUND: &str = "Item not found.";

const fn tool(name: &'static str, path: &'static str, reads_too: &'static [&'static str]) -> Tool {
    Tool {
        name,
        same_as: (Method::GET, path),
        answers_once: false,
        reads_too,
    }
}

const fn change(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::POST, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(SEARCH, ITEMS, &[]),
        tool(DETAIL, ITEM, &[]),
        tool(FEED, ITEMS, &[ITEM]),
        tool(RESOURCE, ITEM, &[]),
        tool(JOB, SYNC_JOB, &[]),
        tool(ROWS, FEED_ROWS, &[]),
        change(FULL, SYNC),
        change(DIAGNOSTICS, REFRESH),
        change(MAINTENANCE, MAINTAIN),
    ],
    runs: |hosted| Arc::new(AgentCatalog::new(hosted)),
};

impl Runs for AgentCatalog {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move {
            match call.tool.name {
                SEARCH => self.found(&call).await,
                FEED => self.feed(&call).await,
                JOB => self.sync_job(&call).await,
                ROWS => self.feed_rows(&call).await,
                FULL => self.sync(&call, Work::Full).await,
                DIAGNOSTICS => self.sync(&call, Work::Diagnostics).await,
                MAINTENANCE => self.maintain(&call).await,
                RESOURCE => {
                    let slug = call.arguments.get("itemSlug").and_then(Value::as_str);
                    let slug = slug.filter(|slug| !slug.is_empty());
                    self.item(slug.ok_or_else(|| told("Unsupported discovery item resource URI."))?)
                        .await
                }
                _ => {
                    let slug = call.text("itemSlug").or_else(|| call.text("id"));
                    let slug = slug.ok_or_else(|| told("itemSlug is required."))?;
                    self.item(&slug).await
                }
            }
        })
    }
}

pub(super) fn told(words: &str) -> Stopped {
    Stopped::Told(words.to_owned())
}

/// `readSearchParams`
fn asked(call: &ToolCall) -> Result<AgentSearch, Stopped> {
    let market_activity = match call.text("marketActivity").as_deref() {
        None => None,
        Some("listings") => Some(MarketActivity::Listings),
        Some("offers") => Some(MarketActivity::Offers),
        Some("any") => Some(MarketActivity::Any),
        Some(_) => return Err(told("marketActivity must be listings, offers, or any.")),
    };
    let limit =
        (call.whole("limit", 1.0)).map_err(|NotWhole| told("limit must be a positive integer."))?;
    let offset = (call.whole("offset", 0.0))
        .map_err(|NotWhole| told("offset must be a non-negative integer."))?;
    Ok(AgentSearch {
        search: call.text("query").or_else(|| call.text("search")),
        category: call.text("category"),
        tag: call.text("tag"),
        blueprint_id: call.text("blueprintId"),
        language: call.text("language"),
        market_activity,
        sort: call.text("sort"),
        status: Some(Status::Active),
        limit: limit.unwrap_or(10.0),
        offset: Some(offset.unwrap_or(0.0)),
        cursor: call.text("cursor"),
        ..AgentSearch::default()
    })
}

impl AgentCatalog {
    /// A page of the search as the shop tells it.
    async fn page(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let asked = asked(call)?;
        let search = || ItemSearch::from_agent(asked);
        let found = self.searching.find(&self.db, search, call.trace.as_ref());
        Ok(searching::body(found.await?)?)
    }

    async fn found(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let mut page = self.page(call).await?;
        let count = page["items"].as_array().map_or(0, Vec::len);
        let mut told = Map::new();
        for name in ["items", "facets", "total"] {
            take(&mut page, name, &mut told);
        }
        told.insert("count".into(), count.into());
        take(&mut page, "nextCursor", &mut told);
        Ok(told.into())
    }

    async fn item(&self, slug: &str) -> Result<Value, Stopped> {
        let item = items::read(&self.db, &self.collation, slug).await?;
        item.filter(is_public).ok_or_else(|| told(NOT_FOUND))
    }

    /// `chatgpt-product-feed/v1`
    async fn feed(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let mut page = self.page(call).await?;
        let slug = |item: &Value| item["slug"].as_str().map(str::to_owned);
        let slugs = page["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(slug);
        let slugs = slugs.collect();
        page["items"].take();
        let addresses = &Addresses::new(&call.origin, &self.pictures);
        let products = self.each(slugs, |item| {
            Some(product(&item.filter(is_public)?, addresses))
        });
        let products: Result<Vec<Value>, Failed> = products.await?.into_iter().flatten().collect();
        let products = products?;
        let mut told = Map::new();
        told.insert("feedFormat".into(), "chatgpt-product-feed/v1".into());
        let count = products.len();
        told.insert("products".into(), products.into());
        take(&mut page, "total", &mut told);
        told.insert("count".into(), count.into());
        take(&mut page, "nextCursor", &mut told);
        Ok(told.into())
    }
}

/// What the page does not have is not told either.
fn take(page: &mut Value, name: &str, told: &mut Map<String, Value>) {
    if let Some(value) = page.get_mut(name) {
        told.insert(name.into(), value.take());
    }
}

/// `isPublicItem`
fn is_public(item: &Value) -> bool {
    item["status"] == "active"
}

fn price(amount: &Value, currency: &Value) -> Result<Value, Failed> {
    let display = shown::price(amount.as_str(), currency.as_str())?;
    Ok(json!({ "currency": currency, "amount": amount, "display": display }))
}

fn availability(quantity: &Value) -> Value {
    let is_there = quantity.as_f64().is_some_and(|quantity| quantity > 0.0);
    let status = if is_there { "in_stock" } else { "out_of_stock" };
    let quantity = if quantity.is_null() {
        &json!(0)
    } else {
        quantity
    };
    json!({ "status": status, "quantity": quantity })
}

/// `productFeedItem`
fn product(item: &Value, addresses: &Addresses) -> Result<Value, Failed> {
    let at = |path: &str, slug: &Value| addresses.of(&format!("/{path}/{}", slug.as_str()?));
    let market = &item["market_summary"];
    let variants = super::listings(item).iter().map(|listing| {
        let summary = &listing["product_summary"];
        let title = if summary.is_null() {
            &item["title"]
        } else {
            summary
        };
        Ok(json!({
            "id": listing["product_id"],
            "listing_id": listing["listing_id"],
            "title": title,
            "url": at("listings", &listing["listing_slug"]),
            "price": price(&listing["price_amount"], &listing["price_currency_code"])?,
            "availability": availability(&listing["visible_quantity"]),
            "seller": {
                "display_name": listing["seller_display_name"],
                "rating": listing["seller_average_rating"],
                "review_count": listing["seller_review_count"],
            },
            "selected_options": listing["selected_options"],
        }))
    });
    let variants: Vec<Value> = variants.collect::<Result<_, Failed>>()?;
    Ok(json!({
        "id": item["catalog_item_id"],
        "title": item["title"],
        "subtitle": item["subtitle"],
        "description": item["description"],
        "url": at("items", &item["slug"]),
        "image_url": addresses.pictures(item).first(),
        "availability": availability(&market["total_visible_quantity"]),
        "price": price(&market["lowest_price_amount"], &market["lowest_price_currency_code"])?,
        "variants": variants,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(arguments: Value) -> ToolCall {
        let Value::Object(arguments) = arguments else {
            unreachable!("arguments are named")
        };
        ToolCall {
            tool: &TOOLS.tools[0],
            arguments,
            caller: None,
            acting: None,
            is_operators: false,
            is_repeat: false,
            origin: "https://shop.example".into(),
            address: None,
            trace: None,
        }
    }

    #[test]
    fn a_search_asks_for_ten_active_items_unless_told_otherwise() {
        let plain = asked(&call(json!({}))).unwrap();
        let usual = AgentSearch {
            status: Some(Status::Active),
            limit: 10.0,
            offset: Some(0.0),
            ..AgentSearch::default()
        };
        assert_eq!(plain, usual);
        let told = asked(&call(json!({
            "query": " ", "search": " pika ", "category": "Cards", "sort": "newest",
            "marketActivity": "offers", "limit": 3, "offset": 20, "cursor": "next",
        })));
        let expected = AgentSearch {
            search: Some("pika".into()),
            category: Some("Cards".into()),
            sort: Some("newest".into()),
            market_activity: Some(MarketActivity::Offers),
            limit: 3.0,
            offset: Some(20.0),
            cursor: Some("next".into()),
            ..usual
        };
        assert_eq!(told.unwrap(), expected);
        for (arguments, words) in [
            (json!({ "limit": 0 }), "limit must be a positive integer."),
            (
                json!({ "offset": -1 }),
                "offset must be a non-negative integer.",
            ),
        ] {
            assert_eq!(asked(&call(arguments)), Err(super::told(words)));
        }
    }

    #[test]
    fn a_feed_tells_what_an_item_costs_and_whether_it_is_there() {
        let addresses = &Addresses::new("https://shop.example", &[]);
        let bare =
            json!({ "catalog_item_id": "itm_1", "title": "One", "slug": "one", "subtitle": null });
        let told = product(&bare, addresses).unwrap();
        assert_eq!(
            told["availability"],
            json!({ "status": "out_of_stock", "quantity": 0 })
        );
        assert_eq!(told["price"]["display"], "Not currently listed");
        assert_eq!(told["url"], "https://shop.example/items/one");
        assert_eq!(
            (&told["image_url"], &told["variants"]),
            (&Value::Null, &json!([]))
        );

        let mut sold = bare.clone();
        sold["market_summary"] = json!({
            "total_visible_quantity": 2, "lowest_price_amount": "1234.50", "lowest_price_currency_code": "USD",
        });
        sold["market_listings"] = json!([{
            "product_id": "prd_1", "listing_slug": "one-a", "product_summary": null,
            "price_amount": "1234.50", "price_currency_code": "U", "visible_quantity": 2,
        }]);
        // No currency has such a name, and the TypeScript API fails at it too.
        assert!(product(&sold, addresses).is_err());
        sold["market_listings"][0]["price_currency_code"] = "USD".into();
        let told = product(&sold, addresses).unwrap();
        assert_eq!(told["price"]["display"], "$1,234.50");
        let variant = &told["variants"][0];
        assert_eq!(
            (&variant["title"], &variant["availability"]["status"]),
            (&json!("One"), &json!("in_stock"))
        );
        assert_eq!(variant["url"], "https://shop.example/listings/one-a");
    }
}
