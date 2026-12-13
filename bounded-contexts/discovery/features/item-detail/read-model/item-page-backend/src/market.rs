//! Public item page market fields. Projection rows are never serialized directly.

use std::{cmp::Ordering, collections::HashMap};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::{ItemPageMarketRows, ItemPageMarketSummary, wire::js_trim};

const LISTING_FIELDS: &[&str] = &[
    "listing_id",
    "listing_slug",
    "product_slug",
    "account_id",
    "seller_slug",
    "seller_display_name",
    "seller_listing_availability_status",
    "seller_listing_availability_reason_category",
    "seller_listing_available_again_on",
    "seller_available_again_at",
    "seller_at_capacity",
    "seller_average_rating",
    "seller_review_count",
    "seller_badges",
    "seller_founder_number",
    "google_shopping_structured_data_payload",
    "catalog_catalog_item_id",
    "catalog_item_slug",
    "product_id",
    "item_title",
    "item_subtitle",
    "selected_options",
    "product_summary",
    "graded_card",
    "ship_from_code",
    "price_amount",
    "price_currency_code",
    "listing_stream_version",
    "shipping_allowance_percentage_bps",
    "max_units_per_order",
    "max_units_per_day",
    "max_units_per_customer_account",
    "status",
    "visible_quantity",
    "created_at",
    "updated_at",
];

const OFFER_FIELDS: &[&str] = &[
    "offer_id",
    "buyer_account_id",
    "catalog_catalog_item_id",
    "product_id",
    "item_title",
    "item_subtitle",
    "selected_options",
    "product_summary",
    "price_amount",
    "price_currency_code",
    "offer_stream_version",
    "quantity_requested",
    "status",
    "accepted_seller_account_id",
    "accepted_at",
    "buyer_slug",
    "buyer_display_name",
    "buyer_average_rating",
    "buyer_review_count",
    "created_at",
    "updated_at",
];

#[derive(Debug, PartialEq, Eq)]
pub enum InvalidMarketRow {
    NotAnObject,
    Field(&'static str),
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ItemPageMarket {
    pub market_summary: Option<ItemPageMarketSummary>,
    pub market_listings: Vec<Value>,
    pub offer_demand_matches: Vec<Value>,
    pub market_products: Vec<ItemPageProductMarket>,
    pub market_product_listings: Vec<Value>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ItemPageProductMarket {
    pub product_id: String,
    pub lowest_listing_id: Option<String>,
    pub best_offer_id: Option<String>,
}

#[derive(Clone, Copy)]
enum RowKind {
    Listing,
    Offer,
}

struct Rank {
    currency: String,
    price: Option<u64>,
    quantity: i64,
    epoch_ms: i64,
    id: String,
}

fn object(row: Value) -> Result<Map<String, Value>, InvalidMarketRow> {
    match row {
        Value::Object(row) => Ok(row),
        _ => Err(InvalidMarketRow::NotAnObject),
    }
}

fn string<'a>(
    row: &'a Map<String, Value>,
    field: &'static str,
) -> Result<&'a str, InvalidMarketRow> {
    row.get(field)
        .and_then(Value::as_str)
        .ok_or(InvalidMarketRow::Field(field))
}

impl Rank {
    fn from_row(row: &Map<String, Value>, kind: RowKind) -> Result<Self, InvalidMarketRow> {
        let (key, quantity) = match kind {
            RowKind::Listing => ("listing_id", 0),
            RowKind::Offer => (
                "offer_id",
                row.get("quantity_requested")
                    .and_then(Value::as_i64)
                    .ok_or(InvalidMarketRow::Field("quantity_requested"))?,
            ),
        };
        let currency = match row.get("price_currency_code") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(text)) => text.clone(),
            Some(_) => return Err(InvalidMarketRow::Field("price_currency_code")),
        };
        let epoch_ms = row
            .get("rank_created_at_ms")
            .and_then(Value::as_i64)
            .filter(|ms| (-8_640_000_000_000_000..=8_640_000_000_000_000).contains(ms))
            .ok_or(InvalidMarketRow::Field("rank_created_at_ms"))?;
        Ok(Self {
            currency,
            price: money_cents(string(row, "price_amount")?),
            quantity,
            epoch_ms,
            id: string(row, key)?.to_owned(),
        })
    }

    fn cmp(
        &self,
        other: &Self,
        kind: RowKind,
        collate: &impl Fn(&str, &str) -> Ordering,
    ) -> Ordering {
        collate(&self.currency, &other.currency)
            .then_with(|| match (self.price, other.price) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => match kind {
                    RowKind::Listing => a.cmp(&b),
                    RowKind::Offer => b.cmp(&a),
                },
            })
            .then_with(|| other.quantity.cmp(&self.quantity))
            .then_with(|| self.epoch_ms.cmp(&other.epoch_ms))
            .then_with(|| collate(&self.id, &other.id))
    }
}

fn listing_fields(mut row: Map<String, Value>) -> Value {
    row.retain(|key, _| LISTING_FIELDS.contains(&key.as_str()));
    row.entry("graded_card").or_insert(Value::Null);
    array_or_empty(&mut row);
    Value::Object(row)
}

fn offer_fields(mut row: Map<String, Value>) -> Value {
    row.retain(|key, _| OFFER_FIELDS.contains(&key.as_str()));
    row.entry("buyer_slug").or_insert(Value::Null);
    row.entry("buyer_average_rating").or_insert(Value::Null);
    if row.get("buyer_review_count").is_none_or(Value::is_null) {
        row.insert("buyer_review_count".into(), 0.into());
    }
    array_or_empty(&mut row);
    Value::Object(row)
}

fn array_or_empty(row: &mut Map<String, Value>) {
    if !row.get("selected_options").is_some_and(Value::is_array) {
        row.insert("selected_options".into(), Value::Array(vec![]));
    }
}

fn sorted_window(
    source: Vec<Value>,
    kind: RowKind,
    collate: &impl Fn(&str, &str) -> Ordering,
) -> Result<Vec<Value>, InvalidMarketRow> {
    let mut ranked = source
        .into_iter()
        .map(|value| {
            let row = object(value)?;
            let rank = Rank::from_row(&row, kind)?;
            let public = match kind {
                RowKind::Listing => listing_fields(row),
                RowKind::Offer => offer_fields(row),
            };
            Ok((rank, public))
        })
        .collect::<Result<Vec<_>, InvalidMarketRow>>()?;
    ranked.sort_by(|(left, _), (right, _)| left.cmp(right, kind, collate));
    Ok(ranked.into_iter().map(|(_, public)| public).collect())
}

fn product_choice<'a>(
    choices: &'a mut Vec<ItemPageProductMarket>,
    index: &mut HashMap<String, usize>,
    key: &str,
) -> &'a mut ItemPageProductMarket {
    let position = *index.entry(key.to_owned()).or_insert_with(|| {
        let position = choices.len();
        choices.push(ItemPageProductMarket {
            product_id: key.to_owned(),
            lowest_listing_id: None,
            best_offer_id: None,
        });
        position
    });
    &mut choices[position]
}

impl ItemPageMarketRows {
    /// The caller supplies the incumbent-compatible collation. Do not substitute byte order.
    pub fn into_public(
        self,
        collate: impl Fn(&str, &str) -> Ordering,
    ) -> Result<ItemPageMarket, InvalidMarketRow> {
        let market_listings = sorted_window(self.listing_window, RowKind::Listing, &collate)?;
        let offer_demand_matches = sorted_window(self.offer_window, RowKind::Offer, &collate)?;
        let mut choices = Vec::new();
        let mut index = HashMap::new();
        let mut product_listings = Vec::with_capacity(self.product_listings.len());
        for listing in self.product_listings {
            let row = object(listing)?;
            let key = string(&row, "product_id")?;
            let id = string(&row, "listing_id")?;
            let choice = product_choice(&mut choices, &mut index, key);
            choice.lowest_listing_id =
                money_cents(string(&row, "price_amount")?).map(|_| id.to_owned());
            product_listings.push(listing_fields(row));
        }
        for offer in self.product_offers {
            let row = object(offer)?;
            let choice = product_choice(&mut choices, &mut index, string(&row, "product_id")?);
            choice.best_offer_id = Some(string(&row, "offer_id")?.to_owned());
        }
        choices.sort_by(|left, right| collate(&left.product_id, &right.product_id));
        Ok(ItemPageMarket {
            market_summary: self.market_summary,
            market_listings,
            offer_demand_matches,
            market_products: choices,
            market_product_listings: product_listings,
        })
    }
}

// Match the non-negative decimal comparison in the incumbent; wire prices stay as text.
fn money_cents(amount: &str) -> Option<u64> {
    const MAX_CENTS: u64 = 999_999_999_999;
    let text = js_trim(amount);
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) if (1..=2).contains(&fraction.len()) => (whole, fraction),
        Some(_) => return None,
        None => (text, ""),
    };
    if whole.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.parse::<u64>().ok()?;
    let fraction = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<u64>().ok()? * 10,
        _ => fraction.parse::<u64>().ok()?,
    };
    let cents = whole.checked_mul(100)?.checked_add(fraction)?;
    (cents <= MAX_CENTS).then_some(cents)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn listing(id: &str, product: &str, price: &str, ms: i64) -> Value {
        json!({
            "listing_id": id, "product_id": product, "price_amount": price,
            "price_currency_code": "USD", "rank_created_at_ms": ms,
            "created_at": "1970-01-01 00:00:00.001999+00", "selected_options": {},
            "seller_badges": ["founder"], "product_measure_snapshot": {"private": true},
            "inventory_item_id": "must_not_reach_buyers"
        })
    }

    fn offer(id: &str, price: &str, quantity: i64, ms: i64) -> Value {
        json!({
            "offer_id": id, "price_amount": price, "price_currency_code": "USD",
            "rank_created_at_ms": ms, "quantity_requested": quantity,
            "buyer_review_count": null, "selected_options": null, "operator_note": "private"
        })
    }

    #[test]
    fn shapes_the_capped_windows_and_uncapped_product_facts_without_leaking_projection_fields() {
        let market = ItemPageMarketRows {
            market_summary: None,
            listing_window: vec![
                listing("invalid", "p_invalid", "1e3", -1),
                listing("zebra", "p_zebra", "9", 1),
                listing("eclair", "p_eclair", "9.00", 1),
                listing("older", "p_older", "9.00", 0),
                listing("cheaper", "p_cheaper", " 8.00 ", 2),
            ],
            offer_window: vec![
                offer("bad", "NaN", 50, 0),
                offer("less", "8.00", 20, 0),
                offer("zebra", "9.00", 2, 1),
                offer("eclair", "9", 2, 1),
                offer("quantity", "9", 4, 2),
            ],
            product_listings: vec![
                listing("out", "p_outside", "99", 0),
                listing("bad_price", "p_invalid", "10000000000", 0),
            ],
            product_offers: vec![
                json!({"product_id": "p_outside", "offer_id": "out_offer"}),
                json!({"product_id": "p_offer_only", "offer_id": "offer_only"}),
            ],
        }
        .into_public(str::cmp)
        .unwrap();
        let listing_ids = market
            .market_listings
            .iter()
            .map(|row| row["listing_id"].as_str().unwrap())
            .collect::<Vec<_>>();
        let offer_ids = market
            .offer_demand_matches
            .iter()
            .map(|row| row["offer_id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            listing_ids,
            ["cheaper", "older", "eclair", "zebra", "invalid"]
        );
        assert_eq!(offer_ids, ["quantity", "eclair", "zebra", "less", "bad"]);
        let listing = &market.market_listings[0];
        assert_eq!(listing["price_amount"], " 8.00 ");
        assert_eq!(listing["created_at"], "1970-01-01 00:00:00.001999+00");
        assert_eq!(listing["seller_badges"], json!(["founder"]));
        assert_eq!(listing["selected_options"], json!([]));
        assert!(listing.get("graded_card").unwrap().is_null());
        for private in [
            "rank_created_at_ms",
            "inventory_item_id",
            "product_measure_snapshot",
            "seller_founder_number",
        ] {
            assert!(listing.get(private).is_none());
        }
        let offer = &market.offer_demand_matches[0];
        assert_eq!(offer["buyer_review_count"], 0);
        assert!(offer.get("buyer_slug").unwrap().is_null());
        assert!(offer.get("operator_note").is_none());
        assert!(offer.get("rank_created_at_ms").is_none());
        assert_eq!(market.market_product_listings[0]["listing_id"], "out");
        assert_eq!(
            serde_json::to_value(market.market_products).unwrap(),
            json!([
                {"product_id":"p_invalid","lowest_listing_id":null,"best_offer_id":null},
                {"product_id":"p_offer_only","lowest_listing_id":null,"best_offer_id":"offer_only"},
                {"product_id":"p_outside","lowest_listing_id":"out","best_offer_id":"out_offer"}
            ])
        );
    }

    #[test]
    fn uses_the_supplied_collation_and_preserves_source_order_for_equal_keys() {
        let rows = vec![
            listing("zebra", "p_zebra", "9", 1),
            listing("eclair-2", "p_two", "9", 1),
            listing("eclair-1", "p_one", "9", 1),
        ];
        let collate = |left: &str, right: &str| {
            let equivalent_eclairs = left.starts_with("eclair-") && right.starts_with("eclair-");
            if equivalent_eclairs {
                Ordering::Equal
            } else {
                left.cmp(right)
            }
        };
        let ranked = sorted_window(rows, RowKind::Listing, &collate).unwrap();
        let ids = ranked
            .iter()
            .map(|row| row["listing_id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(ids, ["eclair-2", "eclair-1", "zebra"]);
    }

    #[test]
    fn refuses_rank_epochs_the_incumbent_cannot_represent_as_dates() {
        let rows = vec![listing("too_far", "p", "8.00", 8_640_000_000_000_001)];
        assert_eq!(
            sorted_window(rows, RowKind::Listing, &str::cmp),
            Err(InvalidMarketRow::Field("rank_created_at_ms"))
        );
    }
}
