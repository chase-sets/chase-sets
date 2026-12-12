//! Assemble the public item-detail response from the Discovery-owned projection.

use std::{cmp::Ordering, collections::HashSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    ItemPageBase, ItemPageLookupError, ItemPageProjection, ItemPageRead,
    contents::{InvalidContentsRow, shape_contents},
    market::{InvalidMarketRow, ItemPageMarket},
    read_item_page_projection,
    wire::{array, string_array},
};

#[derive(Debug, PartialEq, Eq)]
pub enum InvalidItemPageReply {
    CategoryString,
    Market(InvalidMarketRow),
    Contents(InvalidContentsRow),
}

#[derive(Debug, PartialEq, Eq)]
pub enum ItemPageReadError<E> {
    Projection(ItemPageLookupError<E>),
    Reply(InvalidItemPageReply),
}

const ITEM_PAGE_NOT_FOUND: &str = "discovery.features.itemDetail.api.route.item.not.found";

#[derive(Debug, PartialEq)]
pub enum ItemPageResponse {
    Found(Box<ItemPageReply>),
    NotFound,
}

impl ItemPageResponse {
    pub fn status(&self) -> u16 {
        match self {
            Self::Found(_) => 200,
            Self::NotFound => 404,
        }
    }

    /// The host supplies its localized message lookup; a read or mapping error
    /// never reaches this method as a not-found response.
    pub fn into_json(
        self,
        localize: impl FnOnce(&'static str) -> String,
    ) -> Result<Value, serde_json::Error> {
        match self {
            Self::Found(item) => serde_json::to_value(item),
            Self::NotFound => Ok(json!({
                "error": { "code": "not_found", "message": localize(ITEM_PAGE_NOT_FOUND) },
            })),
        }
    }
}

pub async fn read_public_item_page<R: ItemPageRead>(
    read: &R,
    reference: &str,
    collate: impl Fn(&str, &str) -> Ordering,
) -> Result<ItemPageResponse, ItemPageReadError<R::Error>> {
    let page = read_item_page_projection(read, reference)
        .await
        .map_err(ItemPageReadError::Projection)?;
    match page {
        Some(page) => page
            .into_reply(collate)
            .map(|item| ItemPageResponse::Found(Box::new(item)))
            .map_err(ItemPageReadError::Reply),
        None => Ok(ItemPageResponse::NotFound),
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ItemPageReply {
    #[serde(flatten)]
    catalog: ItemPageBase,
    #[serde(flatten)]
    market: ItemPageMarket,
    contents: Vec<Value>,
    included_in: Vec<Value>,
}

impl ItemPageProjection {
    /// Shape the existing API body. The host must supply the incumbent-compatible
    /// collation before this reader can be used for traffic.
    pub fn into_reply(
        self,
        collate: impl Fn(&str, &str) -> Ordering,
    ) -> Result<ItemPageReply, InvalidItemPageReply> {
        let mut catalog = self.base;
        catalog.display_badges = Value::Array(array(catalog.display_badges));
        catalog.categories = Value::Array(categories(catalog.categories)?);
        catalog.tags = Value::Array(string_array(catalog.tags));
        catalog.image_urls = Value::Array(string_array(catalog.image_urls));
        catalog.product_asset_sets = Value::Array(array(catalog.product_asset_sets));
        Ok(ItemPageReply {
            catalog,
            market: self
                .market
                .into_public(collate)
                .map_err(InvalidItemPageReply::Market)?,
            contents: shape_contents(self.contents).map_err(InvalidItemPageReply::Contents)?,
            included_in: shape_contents(self.included_in)
                .map_err(InvalidItemPageReply::Contents)?,
        })
    }
}

fn categories(value: Value) -> Result<Vec<Value>, InvalidItemPageReply> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for entry in array(value) {
        let Value::Object(entry) = entry else {
            continue;
        };
        let id = optional_string(entry.get("categoryId"), "")?;
        if id.is_empty() || !seen.insert(id.clone()) {
            continue;
        }
        let slug = optional_string(entry.get("slug"), &id)?;
        let name = optional_string(entry.get("name"), &id)?;
        result.push(json!({"categoryId": id, "slug": slug, "name": name}));
    }
    Ok(result)
}

fn optional_string(value: Option<&Value>, fallback: &str) -> Result<String, InvalidItemPageReply> {
    match value {
        None | Some(Value::Null) => Ok(fallback.to_owned()),
        Some(value) => js_string(value),
    }
}

fn js_string(value: &Value) -> Result<String, InvalidItemPageReply> {
    Ok(match value {
        Value::Null => "null".into(),
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => js_number(
            number
                .as_f64()
                .ok_or(InvalidItemPageReply::CategoryString)?,
        )?,
        Value::Array(entries) => entries
            .iter()
            .map(|item| optional_string(Some(item), ""))
            .collect::<Result<Vec<_>, _>>()?
            .join(","),
        Value::Object(object) if object.contains_key("toString") => {
            return Err(InvalidItemPageReply::CategoryString);
        }
        Value::Object(_) => "[object Object]".into(),
    })
}

// Use the shortest decimal digits and JavaScript's fixed/scientific notation cutoffs.
fn js_number(number: f64) -> Result<String, InvalidItemPageReply> {
    if !number.is_finite() {
        return Err(InvalidItemPageReply::CategoryString);
    }
    if number == 0.0 {
        return Ok("0".into());
    }
    let scientific = format!("{:e}", number.abs());
    let (mantissa, exponent) = scientific
        .split_once('e')
        .ok_or(InvalidItemPageReply::CategoryString)?;
    let exponent = exponent
        .parse::<i32>()
        .map_err(|_| InvalidItemPageReply::CategoryString)?;
    let sign = if number.is_sign_negative() { "-" } else { "" };
    if !(-6..=20).contains(&exponent) {
        return Ok(format!("{sign}{mantissa}e{exponent:+}"));
    }
    let digits = mantissa.replace('.', "");
    let point = exponent + 1;
    if point <= 0 {
        return Ok(format!("{sign}0.{}{digits}", "0".repeat((-point) as usize)));
    }
    let point = point as usize;
    if point >= digits.len() {
        return Ok(format!(
            "{sign}{digits}{}",
            "0".repeat(point - digits.len())
        ));
    }
    Ok(format!("{sign}{}.{}", &digits[..point], &digits[point..]))
}

#[cfg(test)]
mod tests {
    use crate::{ItemPageMarketRows, tests::base_row};

    use super::*;

    #[test]
    fn assembles_the_flat_public_reply_with_catalog_normalization() {
        let mut base: ItemPageBase = serde_json::from_value(base_row()).unwrap();
        base.categories = json!([
            null, [], {"slug": "no identity"},
            {"categoryId": "games", "slug": "", "name": null, "private": 1},
            {"categoryId": "games", "slug": "ignored"},
            {"categoryId": 3, "slug": false, "name": ["Card", null, 2]},
            {"categoryId": ["series", 1], "name": {"display":"legacy"}},
        ]);
        base.tags = json!(["new", "new", 42, "", "old"]);
        base.display_badges = json!({"wrong":"shape"});
        let page = ItemPageProjection {
            base,
            market: ItemPageMarketRows {
                market_summary: None,
                listing_window: vec![],
                offer_window: vec![],
                product_listings: vec![],
                product_offers: vec![],
            },
            contents: vec![],
            included_in: vec![],
        }
        .into_reply(str::cmp)
        .unwrap();
        let response = ItemPageResponse::Found(Box::new(page));
        assert_eq!(response.status(), 200);
        let reply = response
            .into_json(|_| panic!("a found item must not look up error copy"))
            .unwrap();
        assert_eq!(reply["catalog_item_id"], "cat_current");
        assert_eq!(reply["updated_at"], "2026-03-01 12:00:00.123456+00");
        assert_eq!(reply["tags"], json!(["new", "", "old"]));
        assert_eq!(reply["display_badges"], json!([]));
        assert_eq!(
            reply["categories"],
            json!([
                {"categoryId":"games","slug":"","name":"games"},
                {"categoryId":"3","slug":"false","name":"Card,,2"},
                {"categoryId":"series,1","slug":"series,1","name":"[object Object]"},
            ])
        );
        assert!(reply["market_summary"].is_null());
        for key in [
            "market_listings",
            "offer_demand_matches",
            "market_products",
            "market_product_listings",
            "contents",
            "included_in",
        ] {
            assert_eq!(reply[key], json!([]));
        }
        assert!(reply.get("catalog").is_none());
        assert!(reply.get("market").is_none());
    }

    #[test]
    fn missing_item_keeps_the_api_envelope_and_discovery_localization_key() {
        let response = ItemPageResponse::NotFound;
        assert_eq!(response.status(), 404);
        let reply = response
            .into_json(|key| {
                assert_eq!(
                    key,
                    "discovery.features.itemDetail.api.route.item.not.found"
                );
                "Localized missing item".into()
            })
            .unwrap();
        assert_eq!(
            reply,
            json!({"error":{"code":"not_found","message":"Localized missing item"}})
        );
    }

    #[test]
    fn category_coercion_preserves_number_notation_and_refuses_noncallable_object_overrides() {
        for (value, text) in [
            (json!(-0.0), "0"),
            (json!(1e-6), "0.000001"),
            (json!(1e-7), "1e-7"),
            (json!(1e20), "100000000000000000000"),
            (json!(1e21), "1e+21"),
            (json!(9_007_199_254_740_993_u64), "9007199254740992"),
            (json!(-5.25), "-5.25"),
        ] {
            assert_eq!(js_string(&value).unwrap(), text);
        }
        assert_eq!(
            js_string(&json!({"toString":null})),
            Err(InvalidItemPageReply::CategoryString)
        );
    }
}
