use serde::{Deserialize, Serialize};

use super::{
    LexicalRequest, MarketActivity, PlanError, SearchTerms, Statement, active_terms,
    filters::{
        BaseFilter, Scope, build, build_at, build_without_group, facet_activity_source, grouped,
    },
};
use crate::{Binding, PagePlan};

const FACET_VALUE_LIMIT: usize = 50;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FacetKind {
    Field,
    Reference,
    Dimension,
}

/// The first facet query uses full field/reference scope and a broader
/// dimension scope. Selection and per-group value reads are separate stages.
pub fn compile_facet_summary(
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    page: &PagePlan,
) -> Result<Option<Statement>, PlanError> {
    if !page.load_facets {
        return Ok(None);
    }
    let terms = active_terms(request.paging.search.as_deref(), terms)?;
    let full = build(request, terms, None, Scope::AliasedItems);
    let dimension = build_at(request, terms, None, Scope::DimensionFacets, full.next());
    let sql = format!(
        "SELECT *
         FROM (
           {}
           UNION ALL
           {}
           UNION ALL
           {}
         ) AS summaries
         WHERE id IS NOT NULL
           AND label IS NOT NULL
           AND distinct_count > 0
         ORDER BY coverage DESC, distinct_count DESC, label ASC, id ASC",
        summary_arm(FacetKind::Field, &full),
        summary_arm(FacetKind::Reference, &full),
        summary_arm(FacetKind::Dimension, &dimension),
    );
    let mut bindings = full.bindings;
    bindings.extend(dimension.bindings);
    Ok(Some(Statement {
        kind: Some(super::StatementKind::FacetSummary),
        sql,
        bindings,
    }))
}

/// Every group of one kind with its first values, in one pass over the items.
/// Equal reference and dimension lists are unpacked once and count for every
/// item that has them; an item's fields are nearly always its own. An item
/// holds a field that is not a reference once, so only references and
/// dimensions mark an item's first element of a group or value: the search
/// projection is the only writer of the field list, and it writes one element
/// for each field of the item.
fn summary_arm(kind: FacetKind, filter: &BaseFilter) -> String {
    let FacetShape {
        name,
        group,
        value,
        label,
        ..
    } = shape(kind);
    let (from, conditions) = (&filter.from, filter.conditions.join(" AND "));
    let items = match kind {
        FacetKind::Field => format!(
            "SELECT item.field_filter_values AS elements, 1 AS items FROM {from} WHERE {conditions}"
        ),
        FacetKind::Reference => format!(
            "SELECT item.reference_filter_values AS elements, COUNT(*) AS items FROM {from} WHERE {conditions} GROUP BY item.reference_filter_values"
        ),
        FacetKind::Dimension => items_by_dimension_list(filter),
    };
    let elements = if kind == FacetKind::Field {
        " WHERE COALESCE(element->>'valueType', '') <> 'reference'"
    } else {
        ""
    };
    let sort_columns = sort_columns(kind);
    let order = value_order(kind, "value");
    let (first_of_group, first_of_value, firsts) = if kind == FacetKind::Field {
        ("", "", String::new())
    } else {
        (
            " FILTER (WHERE facet.first_of_group)",
            " FILTER (WHERE facet.first_of_value)",
            format!(
                ",
                   ROW_NUMBER() OVER (PARTITION BY element->>'{group}') = 1 AS first_of_group,
                   ROW_NUMBER() OVER (PARTITION BY element->>'{group}', element->>'{value}') = 1 AS first_of_value"
            ),
        )
    };
    format!(
        "SELECT
             '{name}'::text AS kind,
             id,
             MAX(group_label) AS label,
             SUM(group_items)::integer AS coverage,
             COUNT(value)::integer AS distinct_count,
             jsonb_agg(jsonb_build_object('id', value, 'label', label, 'count', count) ORDER BY facet_rank) FILTER (WHERE facet_rank <= {FACET_VALUE_LIMIT}) AS top_values
           FROM (
             SELECT *, ROW_NUMBER() OVER (PARTITION BY id ORDER BY {order}) AS facet_rank
             FROM (
               SELECT
               facet.value->>'{group}' AS id,
               facet.value->>'{value}' AS value,
               MAX(facet.value->>'label') AS group_label,
               SUM(listed.items){first_of_group} AS group_items,
               MAX(facet.value->>'{label}') AS label,
               COALESCE(SUM(listed.items){first_of_value}, 0)::integer AS count,{sort_columns}
               FROM ({items}) AS listed
               CROSS JOIN LATERAL (
                 SELECT element AS value{firsts}
                 FROM jsonb_array_elements(listed.elements) AS unpacked(element){elements}
               ) AS facet
               GROUP BY facet.value->>'{group}', facet.value->>'{value}'
             ) AS facet_values
           ) AS ranked
           GROUP BY id"
    )
}

/// The distinct dimension lists of the items, each with its number of items.
/// Grouping by the list's key leaves the lists themselves packed.
fn items_by_dimension_list(filter: &BaseFilter) -> String {
    format!(
        "SELECT sample.dimension_filter_values AS elements, counted.items
           FROM (
             SELECT MIN(item.catalog_item_id) AS catalog_item_id, COUNT(*) AS items
             FROM {}
             WHERE {}
             GROUP BY item.dimension_list_key
           ) AS counted
           INNER JOIN discovery_search_items AS sample ON sample.catalog_item_id = counted.catalog_item_id",
        filter.from,
        filter.conditions.join(" AND "),
    )
}

/// The stored element keys of one kind, and the id column its value read returns.
struct FacetShape {
    name: &'static str,
    group: &'static str,
    value: &'static str,
    label: &'static str,
    column: &'static str,
}

fn shape(kind: FacetKind) -> FacetShape {
    match kind {
        FacetKind::Field => FacetShape {
            name: "field",
            group: "fieldId",
            value: "value",
            label: "valueLabel",
            column: "value",
        },
        FacetKind::Reference => FacetShape {
            name: "reference",
            group: "typeKey",
            value: "referenceId",
            label: "referenceLabel",
            column: "reference_id",
        },
        FacetKind::Dimension => FacetShape {
            name: "dimension",
            group: "dimensionId",
            value: "optionId",
            label: "optionLabel",
            column: "option_id",
        },
    }
}

fn sort_columns(kind: FacetKind) -> &'static str {
    match kind {
        FacetKind::Field | FacetKind::Reference => {
            "
                MAX(facet.value->>'sortKind') AS sort_kind,
                MAX(facet.value->>'sortValue') AS sort_value,
                MAX(NULLIF(facet.value->>'sortValue', '')::numeric) FILTER (WHERE facet.value->>'sortKind' = 'number-desc') AS sort_number"
        }
        FacetKind::Dimension => {
            "
                MAX(facet.value->>'valueKind') AS value_kind,
                MIN(NULLIF(facet.value->>'displayOrder', '')::integer) AS display_order,
                MAX(NULLIF(facet.value->>'numericValue', '')::numeric) AS numeric_value"
        }
    }
}

fn value_order(kind: FacetKind, column: &str) -> String {
    match kind {
        FacetKind::Field | FacetKind::Reference => format!(
            "CASE WHEN sort_kind = 'date-desc' THEN sort_value END DESC NULLS LAST, \
             CASE WHEN sort_kind = 'number-desc' THEN sort_number END DESC NULLS LAST, \
             count DESC, label ASC, {column} ASC"
        ),
        FacetKind::Dimension => format!(
            "CASE WHEN value_kind = 'numeric' THEN numeric_value END DESC NULLS LAST, \
             CASE WHEN value_kind IN ('ordered', 'numeric') THEN display_order END ASC NULLS LAST, \
             count DESC, label ASC, {column} ASC"
        ),
    }
}

/// Market activity, stock and price count a dimension's options by the
/// listings and offers that qualify instead of by the items.
pub(super) fn market_constrained(request: &LexicalRequest) -> bool {
    request.market_activity.is_some()
        || request.in_stock
        || request.price_min.is_some()
        || request.price_max.is_some()
}

#[derive(Debug, Serialize)]
pub struct FacetValueRead {
    pub statement: Statement,
    /// Name of the id column returned by this statement.
    pub id_column: &'static str,
    selected: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct FacetValueRow {
    pub id: String,
    pub label: Option<String>,
    pub count: i32,
}

#[derive(Clone, Debug, Serialize)]
pub struct FacetValue {
    pub id: String,
    pub label: Option<String>,
    pub count: i32,
    pub selected: bool,
}

impl FacetValue {
    pub(super) fn from_row(row: FacetValueRow, selected: bool) -> Self {
        let FacetValueRow { id, label, count } = row;
        Self {
            id,
            label,
            count,
            selected,
        }
    }
}

impl FacetValueRead {
    pub fn values(&self, rows: impl IntoIterator<Item = FacetValueRow>) -> Vec<FacetValue> {
        rows.into_iter()
            .map(|row| {
                let selected = self.selected.contains(&row.id);
                FacetValue::from_row(row, selected)
            })
            .collect()
    }
}

/// Plan the value read for a group chosen from the summary. This omits only
/// that group's own selection, and treats market-constrained dimension
/// options as counts of qualifying activity rather than projection rows.
pub fn compile_facet_values(
    request: &LexicalRequest,
    terms: Option<&SearchTerms>,
    kind: FacetKind,
    id: &str,
) -> Result<FacetValueRead, PlanError> {
    let terms = active_terms(request.paging.search.as_deref(), terms)?;
    let selected = grouped(request, kind)
        .into_iter()
        .find_map(|(key, values)| (key == id).then_some(values))
        .unwrap_or_default();
    let FacetShape {
        name: body,
        group: key,
        value: option,
        label,
        column,
    } = shape(kind);
    let constrained = kind == FacetKind::Dimension && market_constrained(request);
    let order = value_order(kind, column);
    let scope = if constrained {
        Scope::DimensionMarketValues
    } else {
        Scope::AliasedItems
    };
    let filter = build_without_group(request, terms, scope, kind, id);
    let statement = if constrained {
        market_dimension_values(request, filter, id, &selected, &order)
    } else {
        let group_slot = filter.next();
        let selected_slot = group_slot + 1;
        let sort_fields = sort_columns(kind);
        let (from, elements, count, conditions) = if kind == FacetKind::Dimension {
            (
                format!("({}) AS listed", items_by_dimension_list(&filter)),
                "listed.elements".to_owned(),
                "COALESCE(SUM(listed.items) FILTER (WHERE facet.counts_item), 0)",
                String::new(),
            )
        } else {
            (
                filter.from.clone(),
                format!("item.{body}_filter_values"),
                // Only read for a field the summary offered, which is never a
                // reference, and an item holds such a field once.
                if kind == FacetKind::Field {
                    "COUNT(*)"
                } else {
                    "COUNT(*) FILTER (WHERE facet.counts_item)"
                },
                format!(" WHERE {}", filter.conditions.join(" AND ")),
            )
        };
        let counts_item = if kind == FacetKind::Field {
            String::new()
        } else {
            format!(", ROW_NUMBER() OVER (PARTITION BY element->>'{option}') = 1 AS counts_item")
        };
        let sql = format!(
            "WITH facet_values AS (
               SELECT
                 facet.value->>'{option}' AS {column},
                 MAX(facet.value->>'{label}') AS label,
                 {count}::integer AS count,{sort_fields},
                 BOOL_OR(facet.value->>'{option}' = ANY(${selected_slot}::text[])) AS selected
               FROM {from}
               CROSS JOIN LATERAL (
                 SELECT element AS value{counts_item}
                 FROM jsonb_array_elements({elements}) AS elements(element)
                 WHERE element->>'{key}' = ${group_slot}
               ) AS facet{conditions}
               GROUP BY facet.value->>'{option}'
             ),
             ranked AS (
               SELECT *, ROW_NUMBER() OVER (ORDER BY selected DESC, {order}) AS facet_rank
               FROM facet_values
             )
             SELECT {column}, label, count
             FROM ranked
             WHERE selected OR facet_rank <= {FACET_VALUE_LIMIT}
             ORDER BY selected DESC, {order}"
        );
        let mut bindings = filter.bindings;
        bindings.extend([
            Binding::Text(id.into()),
            Binding::TextArray(selected.clone()),
        ]);
        Statement {
            kind: Some(match kind {
                FacetKind::Field => super::StatementKind::FieldFacetValues,
                FacetKind::Reference => super::StatementKind::ReferenceFacetValues,
                FacetKind::Dimension => super::StatementKind::DimensionFacetValues,
            }),
            sql,
            bindings,
        }
    };
    Ok(FacetValueRead {
        statement,
        id_column: column,
        selected,
    })
}

fn market_dimension_values(
    request: &LexicalRequest,
    filter: BaseFilter,
    id: &str,
    selected: &[String],
    order: &str,
) -> Statement {
    let group_slot = filter.next();
    let selected_slot = group_slot + 1;
    let mut dimensions = grouped(request, FacetKind::Dimension);
    dimensions.retain(|(group, _)| group != id);
    let activity = facet_activity_source(&dimensions, selected_slot + 1);
    let lists = items_by_dimension_list(&filter);
    let mut bindings = filter.bindings;
    bindings.extend([
        Binding::Text(id.into()),
        Binding::TextArray(selected.to_vec()),
    ]);
    bindings.extend(activity.bindings);
    let mut qualifications = vec![];
    if request.in_stock {
        qualifications.push("market.visible_quantity > 0".into());
    }
    let currency = request
        .price_currency
        .as_ref()
        .filter(|_| request.price_min.is_some() || request.price_max.is_some())
        .map(|code| {
            bindings.push(Binding::Text(code.clone()));
            bindings.len()
        });
    for (price, comparison) in [(&request.price_min, ">="), (&request.price_max, "<=")] {
        if let Some(price) = price {
            bindings.push(Binding::Numeric(price.clone()));
            let slot = bindings.len();
            let amount = "market.lowest_price_amount";
            qualifications.push(match currency {
                None => format!("{amount} {comparison} ${slot}::numeric"),
                Some(currency) => format!(
                    "(market.lowest_price_currency_code IS DISTINCT FROM ${currency} OR {amount} IS NULL OR {amount} {comparison} ${slot}::numeric)"
                ),
            });
        }
    }
    let units = match request.market_activity {
        Some(MarketActivity::Listings) => "market.listing_count",
        Some(MarketActivity::Offers) => "market.offer_count",
        Some(MarketActivity::Any) => "market.listing_count + market.offer_count",
        None => "1",
    };
    if request.market_activity.is_some() {
        qualifications.push(format!("{units} > 0"));
    }
    let qualifications = if qualifications.is_empty() {
        "TRUE".into()
    } else {
        qualifications.join(" AND ")
    };
    let currency_column = if currency.is_none() {
        ""
    } else {
        "\n         CASE WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_currency_code) ELSE NULL END AS lowest_price_currency_code,"
    };
    // The options come from the distinct dimension lists, and an item's own list is read only
    // for an item that has activity: neither unpacks the list of every item.
    let sql = format!(
        "WITH facet_values AS (
           SELECT
             facet.value->>'optionId' AS option_id,
             MAX(facet.value->>'optionLabel') AS label,
             MAX(facet.value->>'valueKind') AS value_kind,
             MIN(NULLIF(facet.value->>'displayOrder', '')::integer) AS display_order,
             MAX(NULLIF(facet.value->>'numericValue', '')::numeric) AS numeric_value,
             BOOL_OR(facet.value->>'optionId' = ANY(${selected_slot}::text[])) AS selected
           FROM ({}) AS listed
           CROSS JOIN LATERAL jsonb_array_elements(listed.elements) AS facet(value)
           WHERE facet.value->>'dimensionId' = ${group_slot}
           GROUP BY facet.value->>'optionId'
         ),
         market_activity AS (
           {}
         ),
         option_activity AS MATERIALIZED (
           SELECT
             activity.catalog_catalog_item_id,
             selected_option.value->>'optionId' AS option_id,
             activity.activity_id, activity.price_amount, activity.price_currency_code, activity.visible_quantity
           FROM market_activity AS activity
           CROSS JOIN LATERAL jsonb_array_elements(activity.selected_options) AS selected_option(value)
           WHERE selected_option.value->>'dimensionId' = ${group_slot}
             AND EXISTS (
               SELECT 1
               FROM {}
               CROSS JOIN LATERAL jsonb_array_elements(item.dimension_filter_values) AS option(value)
               WHERE {}
                 AND item.catalog_item_id = activity.catalog_catalog_item_id
                 AND option.value->>'dimensionId' = ${group_slot}
                 AND option.value->>'optionId' = selected_option.value->>'optionId'
             )
         ), option_market AS (
           SELECT catalog_catalog_item_id, option_id,
             COUNT(DISTINCT activity_id) FILTER (WHERE price_amount IS NOT NULL)::integer AS listing_count,
             COUNT(DISTINCT activity_id) FILTER (WHERE price_amount IS NULL)::integer AS offer_count,
             CASE WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_amount) ELSE NULL END AS lowest_price_amount,{currency_column}
             SUM(visible_quantity) AS visible_quantity
           FROM option_activity GROUP BY catalog_catalog_item_id, option_id
         ), market_counts AS (
           SELECT market.option_id, SUM({units})::integer AS count
           FROM option_market AS market
           WHERE {qualifications}
           GROUP BY market.option_id
         ), counted AS (
           SELECT
             facet_values.option_id,
             facet_values.label,
             COALESCE(market_counts.count, 0)::integer AS count,
             facet_values.value_kind,
             facet_values.display_order,
             facet_values.numeric_value,
             facet_values.selected
           FROM facet_values
           LEFT JOIN market_counts
             ON market_counts.option_id = facet_values.option_id
         ), ranked AS (
           SELECT
             counted.*,
             ROW_NUMBER() OVER (ORDER BY counted.selected DESC, {order}) AS facet_rank
           FROM counted
         )
         SELECT option_id, label, count
         FROM ranked
         WHERE selected OR (count > 0 AND facet_rank <= {FACET_VALUE_LIMIT})
         ORDER BY selected DESC, {order}",
        lists,
        activity.sql,
        filter.from,
        filter.conditions.join(" AND "),
    );
    Statement {
        kind: Some(super::StatementKind::MarketDimensionFacetValues),
        sql,
        bindings,
    }
}
