//! Seller-side projection reads. The caller supplies the resolved account and
//! canonical item from the authorized application handler, not the URL.

use serde_json::{Map, Value};

use crate::{SellerOverlayRead, projection::BoundSelect};

pub struct SellerSupplyReads<'a> {
    pub inventory: BoundSelect<'a, 2>,
    pub stock_location: BoundSelect<'a, 1>,
    pub selected_listing: Option<BoundSelect<'a, 3>>,
}

impl<'a> SellerSupplyReads<'a> {
    pub fn for_overlay(read: &SellerOverlayRead<'a>) -> Self {
        Self {
            inventory: BoundSelect::new(
                include_str!("sql/seller_inventory.sql"),
                [read.account_id, read.catalog_item_id],
            ),
            stock_location: BoundSelect::new(
                include_str!("sql/listing_stock_exists.sql"),
                [read.account_id],
            ),
            selected_listing: read
                .selected_listing_id
                .filter(|id| !id.is_empty())
                .map(|id| {
                    BoundSelect::new(
                        include_str!("sql/selected_listing.sql"),
                        [id, read.account_id, read.catalog_item_id],
                    )
                }),
        }
    }
}

pub struct SellerSupply {
    pub inventory: Vec<Value>,
    pub has_listing_stock_location: bool,
    pub selected_listing: Option<Value>,
}

/// The query adapter supplies decoded PostgreSQL rows in query order.
pub fn map_seller_supply(
    inventory: Vec<Map<String, Value>>,
    stock_location: Option<bool>,
    selected_listing: Option<Map<String, Value>>,
) -> SellerSupply {
    SellerSupply {
        inventory: inventory
            .into_iter()
            .map(|mut row| {
                for key in ["storage_location_name", "ship_from_code"] {
                    if row.get(key).is_none_or(Value::is_null) {
                        row.insert(key.into(), Value::String(String::new()));
                    }
                }
                Value::Object(normalize_options(row))
            })
            .collect(),
        has_listing_stock_location: stock_location.unwrap_or(false),
        selected_listing: selected_listing.map(|row| Value::Object(normalize_options(row))),
    }
}

pub(crate) fn normalize_options(mut row: Map<String, Value>) -> Map<String, Value> {
    if !row.get("selected_options").is_some_and(Value::is_array) {
        row.insert("selected_options".into(), Value::Array(Vec::new()));
    }
    row
}
