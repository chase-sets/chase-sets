use std::collections::HashMap;

use serde::{Deserialize, Deserializer, Serialize, de};
use serde_json::{Map, Value};

use crate::{CursorRow, PagePlan};

const INTERNAL_COLUMNS: &[&str] = &[
    "lowest_price_amount",
    "lowest_price_currency_code",
    "visible_quantity",
    "search_exact_tier",
    "search_title_identity",
];

pub type SearchRow = Map<String, Value>;

pub(super) fn decode_postgres_rank_text(rows: &mut [SearchRow]) -> Result<(), RowError> {
    for row in rows {
        match row.get_mut("search_rank") {
            Some(Value::Null) => {}
            Some(rank @ Value::String(_)) => {
                let number = rank
                    .as_str()
                    .and_then(|text| text.parse::<f64>().ok())
                    .and_then(serde_json::Number::from_f64)
                    .ok_or(RowError("search_rank"))?;
                *rank = Value::Number(number);
            }
            _ => return Err(RowError("search_rank")),
        }
    }
    Ok(())
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MarketSummary {
    lowest_price_amount: Option<String>,
    lowest_price_currency_code: Option<String>,
    active_listing_count: i32,
    total_visible_quantity: i32,
}

#[derive(Debug, Deserialize)]
pub struct MarketSummaryRow {
    catalog_catalog_item_id: String,
    #[serde(flatten)]
    summary: MarketSummary,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LexicalRows {
    pub items: Vec<SearchRow>,
    #[serde(rename = "category_counts")]
    pub category_counts: Vec<CategoryCount>,
    pub total: Option<f64>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CategoryCount {
    pub slug: String,
    #[serde(deserialize_with = "category_count")]
    pub count: u32,
}

fn category_count<'de, D: Deserializer<'de>>(source: D) -> Result<u32, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Count {
        Integer(u32),
        Text(String),
    }
    match Count::deserialize(source)? {
        Count::Integer(count) => Ok(count),
        Count::Text(text) => text.parse().map_err(de::Error::custom),
    }
}

#[derive(Debug)]
pub struct RowError(&'static str);

impl std::fmt::Display for RowError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "invalid Discovery lexical result column: {}", self.0)
    }
}

impl std::error::Error for RowError {}

/// Visible rows and their cursor, before hydration. The same trimmed page is
/// used for market enrichment and projection, so lookahead cannot leak.
pub struct VisibleRows {
    rows: Vec<SearchRow>,
    ids: Vec<String>,
    next_cursor: Option<String>,
    load_total: bool,
    load_facets: bool,
}

impl VisibleRows {
    pub fn new(plan: &PagePlan, mut rows: Vec<SearchRow>) -> Result<Self, RowError> {
        let returned = rows.len();
        rows.truncate(plan.visible_count(returned));
        let ids = item_ids(&rows)?;
        let next_cursor = if plan.offset.is_none() && returned > plan.limit {
            let boundary = rows.last().ok_or(RowError("missing last visible row"))?;
            plan.next_cursor(returned, &cursor_row(boundary)?)
        } else {
            None
        };
        Ok(Self {
            rows,
            ids,
            next_cursor,
            load_total: plan.load_total,
            load_facets: plan.load_facets,
        })
    }

    pub fn ids(&self) -> &[String] {
        &self.ids
    }

    pub fn assemble(
        self,
        count: Option<&str>,
        summaries: Vec<MarketSummaryRow>,
        category_counts: Vec<CategoryCount>,
    ) -> Result<LexicalRows, RowError> {
        let summaries = summaries_by_id(summaries);
        let items = self
            .rows
            .into_iter()
            .zip(&self.ids)
            .map(|(mut row, id)| {
                // Not `remove`: with preserve_order it moves the last column into the gap.
                row.retain(|column, _| !INTERNAL_COLUMNS.contains(&column.as_str()));
                with_market_summary(row, summaries.get(id))
            })
            .collect();
        let total = if self.load_total {
            count
                .map(|count| count.parse::<u64>().map(|count| count as f64))
                .transpose()
                .map_err(|_| RowError("count"))?
        } else {
            None
        };
        Ok(LexicalRows {
            items,
            category_counts: if self.load_facets {
                category_counts
            } else {
                Vec::new()
            },
            total,
            next_cursor: self.next_cursor,
        })
    }
}

pub(super) fn summaries_by_id(summaries: Vec<MarketSummaryRow>) -> HashMap<String, MarketSummary> {
    summaries
        .into_iter()
        .map(|row| (row.catalog_catalog_item_id, row.summary))
        .collect()
}

pub(super) fn item_ids(rows: &[SearchRow]) -> Result<Vec<String>, RowError> {
    rows.iter()
        .map(|row| string(row, "catalog_item_id").map(str::to_owned))
        .collect()
}

pub(super) fn with_market_summary(
    mut row: SearchRow,
    summary: Option<&MarketSummary>,
) -> SearchRow {
    let summary = summary.map_or(Value::Null, |summary| {
        serde_json::to_value(summary).expect("market summary is serializable")
    });
    row.insert("market_summary".into(), summary);
    row
}

fn string<'a>(row: &'a SearchRow, key: &'static str) -> Result<&'a str, RowError> {
    row.get(key).and_then(Value::as_str).ok_or(RowError(key))
}

fn numeric(row: &SearchRow, key: &'static str) -> Result<Option<f64>, RowError> {
    match row.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(value)) => value.as_f64().map(Some).ok_or(RowError(key)),
        Some(Value::String(value)) => value.parse().map(Some).map_err(|_| RowError(key)),
        _ => Err(RowError(key)),
    }
}

fn cursor_row(row: &SearchRow) -> Result<CursorRow, RowError> {
    let base_match = match row.get("search_base_match") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(value)) => Some(*value),
        _ => return Err(RowError("search_base_match")),
    };
    let lowest_price_amount = match row.get("lowest_price_amount") {
        Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.clone()),
        _ => return Err(RowError("lowest_price_amount")),
    };
    Ok(CursorRow {
        id: string(row, "catalog_item_id")?.into(),
        title: string(row, "title")?.into(),
        updated_at: string(row, "updated_at")?.into(),
        rank: numeric(row, "search_rank")?,
        base_match,
        tier: numeric(row, "search_exact_tier")?,
        lowest_price_amount,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn rank_text_keeps_the_incumbent_number_in_items_and_cursor() {
        let request = serde_json::from_value(json!({ "search": "mew", "limit": 1 })).unwrap();
        let plan = PagePlan::new(&request, 0, false).unwrap();
        let row = |id: &str, rank| {
            json!({
                "catalog_item_id": id, "title": "Mew", "updated_at": "2024-01-01T00:00:00.000Z",
                "lowest_price_amount": null,
                "search_rank": rank, "search_base_match": true, "search_exact_tier": 1,
            })
            .as_object()
            .unwrap()
            .clone()
        };
        let mut text = vec![row("cat_a", json!("0.1")), row("cat_b", Value::Null)];
        decode_postgres_rank_text(&mut text).unwrap();
        assert!(text[1]["search_rank"].is_null());
        let result = |rows| {
            VisibleRows::new(&plan, rows)
                .unwrap()
                .assemble(None, vec![], vec![])
                .unwrap()
        };
        let native = result(text);
        let incumbent = result(vec![row("cat_a", json!(0.1)), row("cat_b", Value::Null)]);
        let widened = result(vec![
            row("cat_a", json!(f64::from(0.1_f32))),
            row("cat_b", Value::Null),
        ]);
        assert_eq!(native.items, incumbent.items);
        assert_eq!(native.items[0]["search_rank"], json!(0.1));
        assert!(native.next_cursor.is_some());
        assert_eq!(native.next_cursor, incumbent.next_cursor);
        assert_ne!(native.next_cursor, widened.next_cursor);
    }

    #[test]
    fn rank_text_refuses_missing_nonfinite_and_wrong_transport_values() {
        for value in [json!("NaN"), json!("Infinity"), json!("abc"), json!(0.1)] {
            let mut rows = [Map::from_iter([("search_rank".into(), value)])];
            assert!(decode_postgres_rank_text(&mut rows).is_err());
        }
        assert!(decode_postgres_rank_text(&mut [Map::new()]).is_err());
    }
}
