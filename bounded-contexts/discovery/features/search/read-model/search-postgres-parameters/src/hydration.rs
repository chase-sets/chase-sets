//! Decode fixed search hydration and support results. These functions only consume
//! descriptions and binary values supplied by the owning driver's read.

use chase_sets_discovery_search_paging::lexical::{
    CategoryCount, FacetKind, FacetSummary, FacetValueRow, MarketSummaryRow, SearchRow,
    correction::Terms, interpretation::CatalogOptionRow,
};
use postgres_types::Type;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::{PreparedRows, items::ItemRowError, rows::Column};

const TOTAL: &[Column] = &[("count", Type::INT8, false)];
const CATEGORIES: &[Column] = &[("slug", Type::TEXT, false), ("count", Type::INT4, false)];
const MARKET: &[Column] = &[
    ("catalog_catalog_item_id", Type::TEXT, false),
    ("lowest_price_amount", Type::TEXT, true),
    ("lowest_price_currency_code", Type::TEXT, true),
    ("active_listing_count", Type::INT4, false),
    ("total_visible_quantity", Type::INT4, false),
];
const FACET_SUMMARY: &[Column] = &[
    ("kind", Type::TEXT, false),
    ("id", Type::TEXT, false),
    ("label", Type::TEXT, false),
    ("coverage", Type::INT4, false),
    ("distinct_count", Type::INT4, false),
    ("top_values", Type::JSONB, false),
];
const SERVED_SET_CODE: &[Column] = &[("set_code", Type::TEXT, false)];
const CATALOG_OPTION: &[Column] = &[
    ("dimension_id", Type::TEXT, false),
    ("option_id", Type::TEXT, false),
    ("code", Type::TEXT, false),
    ("label", Type::TEXT, false),
    ("numeric_value", Type::TEXT, true),
];
const CORRECTION_TERMS: &[Column] = &[
    ("literal", Type::BOOL, false),
    ("prefix", Type::BOOL, false),
    ("candidates", Type::TEXT_ARRAY, false),
];

fn from_cells<R: DeserializeOwned>(row: SearchRow) -> Result<R, ItemRowError> {
    serde_json::from_value(Value::Object(row)).map_err(|_| ItemRowError::Content)
}

pub fn prepare_total<'a>(
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<String>, ItemRowError> {
    PreparedRows::new(TOTAL.iter().cloned(), columns, |mut row| {
        match row.remove("count") {
            Some(Value::String(count)) if !count.starts_with('-') => Ok(count),
            _ => Err(ItemRowError::Content),
        }
    })
}

pub fn prepare_categories<'a>(
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<CategoryCount>, ItemRowError> {
    PreparedRows::new(CATEGORIES.iter().cloned(), columns, from_cells)
}

/// Use with `market_summary_statement_with_text_price`, not the numeric
/// subquery used for selected-price sorting and predicates.
pub fn prepare_market_summaries<'a>(
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<MarketSummaryRow>, ItemRowError> {
    PreparedRows::new(MARKET.iter().cloned(), columns, from_cells)
}

pub fn prepare_facet_summaries<'a>(
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<FacetSummary>, ItemRowError> {
    PreparedRows::new(FACET_SUMMARY.iter().cloned(), columns, from_cells)
}

pub fn prepare_served_set_codes<'a>(
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<String>, ItemRowError> {
    PreparedRows::new(
        SERVED_SET_CODE.iter().cloned(),
        columns,
        |mut row| match row.remove("set_code") {
            Some(Value::String(code)) => Ok(code),
            _ => Err(ItemRowError::Content),
        },
    )
}

pub fn prepare_catalog_options<'a>(
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<CatalogOptionRow>, ItemRowError> {
    PreparedRows::new(CATALOG_OPTION.iter().cloned(), columns, from_cells)
}

pub fn prepare_correction_terms<'a>(
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<Terms>, ItemRowError> {
    PreparedRows::new(CORRECTION_TERMS.iter().cloned(), columns, from_cells)
}

pub fn prepare_facet_values<'a>(
    kind: FacetKind,
    columns: impl IntoIterator<Item = (&'a str, &'a Type)>,
) -> Result<PreparedRows<FacetValueRow>, ItemRowError> {
    fn facet_id(mut row: SearchRow, column: &str) -> Result<FacetValueRow, ItemRowError> {
        let id = row.remove(column).ok_or(ItemRowError::Content)?;
        row.insert("id".into(), id);
        from_cells(row)
    }
    let (id_column, decode): (_, fn(SearchRow) -> _) = match kind {
        FacetKind::Field => ("value", |row| facet_id(row, "value")),
        FacetKind::Reference => ("reference_id", |row| facet_id(row, "reference_id")),
        FacetKind::Dimension => ("option_id", |row| facet_id(row, "option_id")),
    };
    let expected = [
        (id_column, Type::TEXT, false),
        ("label", Type::TEXT, true),
        ("count", Type::INT4, false),
    ];
    PreparedRows::new(expected, columns, decode)
}

#[cfg(test)]
mod tests {
    use bytes::BytesMut;
    use postgres_types::{FromSql, ToSql};

    use super::*;
    use crate::items::ItemCell;

    type DriverError = Box<dyn std::error::Error + Sync + Send>;

    fn description(layout: &[Column]) -> impl Iterator<Item = (&str, &Type)> {
        layout.iter().map(|(name, ty, _)| (*name, ty))
    }

    #[test]
    fn valid_category_batch_is_ordered_and_a_later_null_refuses_the_batch() {
        let prepared = prepare_categories(description(CATEGORIES)).unwrap();
        let rows = prepared
            .decode_all(["b", "a"], |slug, index| {
                let bytes: &[u8] = if index == 0 {
                    slug.as_bytes()
                } else {
                    &[0, 0, 0, 2]
                };
                ItemCell::from_sql(&CATEGORIES[index].1, bytes).map(Some)
            })
            .unwrap();
        assert_eq!(
            rows.iter().map(|row| row.slug.as_str()).collect::<Vec<_>>(),
            ["b", "a"]
        );
        assert!(matches!(
            prepared.decode_all(["b", "a"], |slug, index| {
                if index == 1 && *slug == "a" {
                    return Ok(None);
                }
                let bytes: &[u8] = if index == 0 {
                    slug.as_bytes()
                } else {
                    &[0, 0, 0, 2]
                };
                ItemCell::from_sql(&CATEGORIES[index].1, bytes).map(Some)
            }),
            Err(ItemRowError::Value { index: 1 })
        ));
    }

    #[test]
    fn support_reads_preserve_the_code_decimal_and_ordered_terms() {
        let served_sets = prepare_served_set_codes(description(SERVED_SET_CODE)).unwrap();
        let code = served_sets
            .decode(|_| ItemCell::from_sql(&Type::TEXT, b"sv4").map(Some))
            .unwrap();
        assert_eq!(code, "sv4");
        assert_eq!(
            served_sets.decode::<()>(|_| Ok(None)),
            Err(ItemRowError::Value { index: 0 })
        );

        let raw_option: [&[u8]; 5] = [b"dim_grade", b"opt_9", b"9", b"9", b"9.000"];
        let option = prepare_catalog_options(description(CATALOG_OPTION))
            .unwrap()
            .decode(|index| {
                ItemCell::from_sql(&CATALOG_OPTION[index].1, raw_option[index]).map(Some)
            })
            .unwrap();
        assert_eq!(option.numeric_value.as_deref(), Some("9.000"));

        let candidates = vec!["pikachu".to_string(), "pichu".to_string()];
        let mut binary = BytesMut::new();
        candidates.to_sql(&Type::TEXT_ARRAY, &mut binary).unwrap();
        let reads: [&[u8]; 3] = [&[0], &[1], &binary];
        let terms = prepare_correction_terms(description(CORRECTION_TERMS))
            .unwrap()
            .decode(|index| ItemCell::from_sql(&CORRECTION_TERMS[index].1, reads[index]).map(Some))
            .unwrap();
        assert!(!terms.literal);
        assert!(terms.prefix);
        assert_eq!(terms.candidates, candidates);
        let mislabeled = [
            ("literal", &Type::BOOL),
            ("prefix", &Type::BOOL),
            ("candidates", &Type::TEXT),
        ];
        assert!(matches!(
            prepare_correction_terms(mislabeled),
            Err(ItemRowError::Column { index: 2 })
        ));
    }

    #[test]
    fn total_keeps_postgres_int8_precision_and_refuses_a_negative_count() {
        let exact = 9_007_199_254_740_993_i64.to_be_bytes();
        let negative = (-1_i64).to_be_bytes();
        let count = prepare_total(description(TOTAL)).unwrap();
        assert_eq!(
            count
                .decode(|_| ItemCell::from_sql(&Type::INT8, &exact).map(Some))
                .unwrap(),
            "9007199254740993",
        );
        assert_eq!(
            count.decode(|_| ItemCell::from_sql(&Type::INT8, &negative).map(Some)),
            Err(ItemRowError::Content),
        );
        assert!(matches!(
            prepare_total([("count", &Type::INT4)]),
            Err(ItemRowError::Column { index: 0 })
        ));
    }

    #[test]
    fn market_prices_must_be_text_and_categories_use_integer_counts() {
        let raw: [&[u8]; 5] = [
            b"cat_a",
            b"9007199254740993.01",
            b"USD",
            &[0, 0, 0, 1],
            &[0, 0, 0, 2],
        ];
        let market = prepare_market_summaries(description(MARKET))
            .unwrap()
            .decode(|index| ItemCell::from_sql(&MARKET[index].1, raw[index]).map(Some));
        assert!(market.is_ok());
        let mut numeric: Vec<_> = description(MARKET).collect();
        numeric[1].1 = &Type::NUMERIC;
        assert!(matches!(
            prepare_market_summaries(numeric),
            Err(ItemRowError::Column { index: 1 })
        ));

        let category = prepare_categories(description(CATEGORIES))
            .unwrap()
            .decode(|index| {
                ItemCell::from_sql(
                    &CATEGORIES[index].1,
                    if index == 0 { b"sealed" } else { &[0, 0, 0, 4] },
                )
                .map(Some)
            })
            .unwrap();
        assert_eq!(category.slug, "sealed");
        assert_eq!(category.count, 4);
    }

    #[test]
    fn facets_keep_the_compiled_value_alias_and_nullable_label() {
        let raw: [&[u8]; 6] = [
            b"dimension",
            b"form",
            b"Form",
            &[0, 0, 0, 4],
            &[0, 0, 0, 2],
            b"\x01[{\"id\":\"raw\",\"label\":\"Raw\",\"count\":4},{\"id\":\"graded\",\"label\":null,\"count\":1}]",
        ];
        let group = prepare_facet_summaries(description(FACET_SUMMARY))
            .unwrap()
            .decode(|index| ItemCell::from_sql(&FACET_SUMMARY[index].1, raw[index]).map(Some))
            .unwrap();
        assert_eq!(group.kind, FacetKind::Dimension);
        let first: Vec<_> = group
            .top_values
            .iter()
            .map(|value| (value.id.as_str(), value.label.as_deref(), value.count))
            .collect();
        assert_eq!(first, [("raw", Some("Raw"), 4), ("graded", None, 1)]);
        let fields = [
            ("option_id", &Type::TEXT),
            ("label", &Type::TEXT),
            ("count", &Type::INT4),
        ];
        let choice = prepare_facet_values(group.kind, fields)
            .unwrap()
            .decode(|index| -> Result<_, DriverError> {
                match index {
                    0 => ItemCell::from_sql(&Type::TEXT, b"raw").map(Some),
                    1 => Ok(None),
                    _ => ItemCell::from_sql(&Type::INT4, &[0, 0, 0, 1]).map(Some),
                }
            })
            .unwrap();
        assert_eq!(choice.id, "raw");
        assert_eq!(choice.label, None);
        assert_eq!(choice.count, 1);
        assert!(matches!(
            prepare_facet_values(FacetKind::Reference, fields),
            Err(ItemRowError::Column { index: 0 })
        ));
    }
}
