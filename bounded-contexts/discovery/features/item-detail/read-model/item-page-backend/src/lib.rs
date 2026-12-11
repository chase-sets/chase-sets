//! Owned projection inputs for Discovery's public item-detail read.
//! This is not an HTTP reply: wire shaping follows these reads.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub mod contents;
pub mod market;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod reply;

mod wire;

const PAGE: &str = include_str!("item_page.sql");
const MARKET_SUMMARY: &str = include_str!("sql/market_summary.sql");
const LISTING_WINDOW: &str = include_str!("sql/listing_window.sql");
const OFFER_WINDOW: &str = include_str!("sql/offer_window.sql");
const PRODUCT_LISTINGS: &str = include_str!("sql/product_listings.sql");
const PRODUCT_OFFERS: &str = include_str!("sql/product_offers.sql");
const CONTENTS: &str = include_str!("sql/contents.sql");
const INCLUDED_IN: &str = include_str!("sql/included_in.sql");

/// A fixed Discovery SELECT, bound to an address for lookup or a canonical item ID for detail reads.
pub struct ItemPageSelect<'a> {
    sql: &'static str,
    key: &'a str,
}

impl<'a> ItemPageSelect<'a> {
    pub fn sql(&self) -> &'static str {
        self.sql
    }

    pub fn params(&self) -> [&'a str; 1] {
        [self.key]
    }
}

/// A read borrowed by a Corten handler can continue after an await on a
/// different executor thread. Neither the port nor its errors need a static
/// lifetime for an individual request.
pub trait ItemPageRead: Sync {
    type Error: Send;

    fn rows(
        &self,
        statement: ItemPageSelect<'_>,
    ) -> impl Future<Output = Result<Vec<Value>, Self::Error>> + Send;
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
pub struct ItemPageBase {
    pub catalog_item_id: String,
    pub slug: String,
    pub language_code: String,
    pub title_i18n: Value,
    pub title: String,
    pub subtitle_i18n: Value,
    pub subtitle: Option<String>,
    pub display_badges: Value,
    pub description_i18n: Value,
    pub description: String,
    pub blueprint_id: Option<String>,
    pub blueprint: Value,
    pub status: String,
    pub field_values: Value,
    pub categories: Value,
    pub tags: Value,
    pub image_urls: Value,
    pub product_asset_sets: Value,
    pub image_fallback: Value,
    pub product_schema: Value,
    pub updated_at: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ItemPageLookupError<E> {
    Read(E),
    InvalidRow,
}

#[derive(Debug, Deserialize, PartialEq, Serialize)]
pub struct ItemPageMarketSummary {
    pub lowest_price_amount: Option<String>,
    pub lowest_price_currency_code: Option<String>,
    pub active_listing_count: i32,
    pub total_visible_quantity: i32,
}

#[derive(Debug, PartialEq)]
pub struct ItemPageProjection {
    pub base: ItemPageBase,
    pub market: ItemPageMarketRows,
    pub contents: Vec<Value>,
    pub included_in: Vec<Value>,
}

#[derive(Debug, PartialEq)]
pub struct ItemPageMarketRows {
    pub market_summary: Option<ItemPageMarketSummary>,
    pub listing_window: Vec<Value>,
    pub offer_window: Vec<Value>,
    pub product_listings: Vec<Value>,
    pub product_offers: Vec<Value>,
}

async fn read_fixed<R: ItemPageRead>(
    read: &R,
    sql: &'static str,
    key: &str,
) -> Result<Vec<Value>, ItemPageLookupError<R::Error>> {
    read.rows(ItemPageSelect { sql, key })
        .await
        .map_err(ItemPageLookupError::Read)
}

pub async fn read_item_page_base<R: ItemPageRead>(
    read: &R,
    reference: &str,
) -> Result<Option<ItemPageBase>, ItemPageLookupError<R::Error>> {
    read_fixed(read, PAGE, reference)
        .await?
        .into_iter()
        .next()
        .map(|row| serde_json::from_value(row).map_err(|_| ItemPageLookupError::InvalidRow))
        .transpose()
}

pub async fn read_item_page_projection<R: ItemPageRead>(
    read: &R,
    reference: &str,
) -> Result<Option<ItemPageProjection>, ItemPageLookupError<R::Error>> {
    let Some(base) = read_item_page_base(read, reference).await? else {
        return Ok(None);
    };
    let key = &base.catalog_item_id;
    let market_summary = read_fixed(read, MARKET_SUMMARY, key)
        .await?
        .into_iter()
        .next()
        .map(|row| {
            serde_json::from_value::<ItemPageMarketSummary>(row)
                .map_err(|_| ItemPageLookupError::InvalidRow)
        })
        .transpose()?
        .filter(|summary| summary.active_listing_count > 0);
    let listing_window = read_fixed(read, LISTING_WINDOW, key).await?;
    let offer_window = read_fixed(read, OFFER_WINDOW, key).await?;
    // These are separate from the capped public windows; a product's selected row
    // can be outside its window.
    let product_listings = read_fixed(read, PRODUCT_LISTINGS, key).await?;
    let product_offers = read_fixed(read, PRODUCT_OFFERS, key).await?;
    let contents = read_fixed(read, CONTENTS, key).await?;
    let included_in = read_fixed(read, INCLUDED_IN, key).await?;
    Ok(Some(ItemPageProjection {
        base,
        market: ItemPageMarketRows {
            market_summary,
            listing_window,
            offer_window,
            product_listings,
            product_offers,
        },
        contents,
        included_in,
    }))
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        pin::pin,
        sync::Mutex,
        task::{Context, Poll, Waker},
    };

    use serde_json::json;

    use super::*;

    struct FixtureRead<'a> {
        reference: &'a str,
        row: Result<Option<Value>, &'static str>,
    }

    impl ItemPageRead for FixtureRead<'_> {
        type Error = &'static str;

        async fn rows(&self, statement: ItemPageSelect<'_>) -> Result<Vec<Value>, Self::Error> {
            assert_eq!(statement.sql(), PAGE);
            assert_eq!(statement.params(), [self.reference]);
            self.row.clone().map(|row| row.into_iter().collect())
        }
    }

    fn lookup(
        reference: &str,
        row: Result<Option<Value>, &'static str>,
    ) -> Result<Option<ItemPageBase>, ItemPageLookupError<&'static str>> {
        let read = FixtureRead { row, reference };
        let mut result = pin!(read_item_page_base(&read, reference));
        let Poll::Ready(value) = result
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("fixture read must be immediately ready");
        };
        value
    }

    pub(crate) fn base_row() -> Value {
        json!({
            "catalog_item_id": "cat_current",
            "slug": "item-current",
            "language_code": "en",
            "title_i18n": {"defaultLocale": "en", "values": {"en": "Item"}},
            "title": "Item",
            "subtitle_i18n": null,
            "subtitle": null,
            "display_badges": [],
            "description_i18n": {},
            "description": "",
            "blueprint_id": null,
            "blueprint": null,
            "status": "published",
            "field_values": [],
            "categories": [{"categoryId": "cat_games", "slug": "games", "name": "Games"}],
            "tags": ["new", "new"],
            "image_urls": [],
            "product_asset_sets": [],
            "image_fallback": null,
            "product_schema": {"nested": [1, null]},
            "updated_at": "2026-03-01 12:00:00.123456+00"
        })
    }

    #[test]
    fn returns_the_canonical_identity_and_preserves_projected_metadata() {
        let token = "old/item'--";
        let row = base_row();
        let page = lookup(token, Ok(Some(row.clone()))).unwrap().unwrap();
        assert_eq!(page.catalog_item_id, "cat_current");
        assert_eq!(page.slug, "item-current");
        assert_eq!(page.subtitle, None);
        assert_eq!(page.categories, row["categories"]);
        assert_eq!(page.tags, row["tags"]);
        assert_eq!(page.product_schema, row["product_schema"]);
        assert_eq!(page.updated_at, "2026-03-01 12:00:00.123456+00");
        assert!(!PAGE.contains(token));
    }

    #[test]
    fn separates_missing_items_from_bad_rows_and_read_failures() {
        assert_eq!(lookup("", Ok(None)), Ok(None));
        assert_eq!(
            lookup("broken", Ok(Some(json!({})))),
            Err(ItemPageLookupError::InvalidRow)
        );
        assert_eq!(
            lookup("unread", Err("disconnected")),
            Err(ItemPageLookupError::Read("disconnected"))
        );
    }

    #[test]
    fn public_reply_can_suspend_with_a_borrowed_read_without_turning_failure_into_a_404() {
        struct YieldingRead<'a>(&'a str);

        impl ItemPageRead for YieldingRead<'_> {
            type Error = &'static str;

            async fn rows(&self, statement: ItemPageSelect<'_>) -> Result<Vec<Value>, Self::Error> {
                let mut yielded = false;
                std::future::poll_fn(|context| {
                    if yielded {
                        Poll::Ready(())
                    } else {
                        yielded = true;
                        context.waker().wake_by_ref();
                        Poll::Pending
                    }
                })
                .await;
                assert_eq!(statement.sql(), PAGE);
                assert_eq!(statement.params(), [self.0]);
                Err("read interrupted")
            }
        }

        fn send_future<F: Future + Send>(future: F) -> F {
            future
        }
        let reference = String::from("retired-item");
        let read = YieldingRead(&reference);
        let mut future = pin!(send_future(reply::read_public_item_page(
            &read,
            &reference,
            str::cmp
        )));
        let mut context = Context::from_waker(Waker::noop());
        assert!(future.as_mut().poll(&mut context).is_pending());
        assert_eq!(
            future.as_mut().poll(&mut context),
            Poll::Ready(Err(reply::ItemPageReadError::Projection(
                ItemPageLookupError::Read("read interrupted")
            )))
        );
    }

    type ScriptResult = Result<Vec<Value>, &'static str>;
    type Step = (&'static str, &'static str, ScriptResult);
    struct ProjectionFixture(Mutex<VecDeque<Step>>);

    impl ItemPageRead for ProjectionFixture {
        type Error = &'static str;

        async fn rows(&self, statement: ItemPageSelect<'_>) -> ScriptResult {
            let (sql, key, result) = self
                .0
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected extra read");
            assert_eq!(statement.sql(), sql);
            assert_eq!(statement.params(), [key]);
            result
        }
    }

    fn projection(
        steps: Vec<Step>,
    ) -> Result<Option<ItemPageProjection>, ItemPageLookupError<&'static str>> {
        let reader = ProjectionFixture(Mutex::new(VecDeque::from(steps)));
        let mut future = pin!(read_item_page_projection(&reader, "retired-slug"));
        let Poll::Ready(result) = future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("fixture reads must be immediately ready");
        };
        assert!(
            reader.0.lock().unwrap().is_empty(),
            "not all expected reads ran"
        );
        result
    }

    #[test]
    fn scopes_all_dependent_reads_to_the_canonical_id_and_keeps_product_reads_separate() {
        let window = json!({"listing_id": "lst_window"});
        let outside = json!({"listing_id": "lst_outside_window"});
        let offers = json!({"offer_id": "off_window"});
        let product_offers =
            json!({"offer_id": "off_outside_window", "product_id": "product_outside"});
        let contents = json!({"line_id": "line_contained"});
        let included_in = json!({"line_id": "line_container"});
        let page = projection(vec![
            (PAGE, "retired-slug", Ok(vec![base_row()])),
            (
                MARKET_SUMMARY,
                "cat_current",
                Ok(vec![json!({
                    "lowest_price_amount": null, "lowest_price_currency_code": null,
                    "active_listing_count": 2, "total_visible_quantity": 4
                })]),
            ),
            (LISTING_WINDOW, "cat_current", Ok(vec![window.clone()])),
            (OFFER_WINDOW, "cat_current", Ok(vec![offers.clone()])),
            (PRODUCT_LISTINGS, "cat_current", Ok(vec![outside.clone()])),
            (
                PRODUCT_OFFERS,
                "cat_current",
                Ok(vec![product_offers.clone()]),
            ),
            (CONTENTS, "cat_current", Ok(vec![contents.clone()])),
            (INCLUDED_IN, "cat_current", Ok(vec![included_in.clone()])),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            page.market.market_summary.unwrap(),
            ItemPageMarketSummary {
                lowest_price_amount: None,
                lowest_price_currency_code: None,
                active_listing_count: 2,
                total_visible_quantity: 4,
            }
        );
        assert_eq!(page.market.listing_window, vec![window]);
        assert_eq!(page.market.product_listings, vec![outside]);
        assert_eq!(page.market.offer_window, vec![offers]);
        assert_eq!(page.market.product_offers, vec![product_offers]);
        assert_eq!(page.contents, vec![contents]);
        assert_eq!(page.included_in, vec![included_in]);
    }

    #[test]
    fn missing_pages_stop_before_market_reads_and_failures_do_not_look_empty() {
        assert_eq!(
            projection(vec![(PAGE, "retired-slug", Ok(vec![]))]),
            Ok(None)
        );
        assert_eq!(
            projection(vec![
                (PAGE, "retired-slug", Ok(vec![base_row()])),
                (MARKET_SUMMARY, "cat_current", Err("unavailable"))
            ]),
            Err(ItemPageLookupError::Read("unavailable"))
        );
    }
}
