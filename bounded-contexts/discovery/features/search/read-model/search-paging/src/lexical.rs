//! Compile the Discovery lexical list and its optional count. All request
//! values are bindings; only this module selects SQL columns and predicates.

pub mod correction;
mod execute;
mod facet_groups;
mod facets;
mod filters;
pub mod interpretation;
mod page;
pub mod recovery;
pub mod retrieve;
pub mod semantic;
mod structured;
pub mod text;
mod text_unicode17;

pub use execute::{
    CountRead, FilterCounts, InitialRetrieval, InitialRetrievalMode, LexicalQueryPort,
    LexicalReadError, LexicalReadOptions, ListRows, SearchPage, read_initial_page,
    read_lexical_page,
};
pub use facet_groups::{
    FacetBatchLengthError, FacetGroup, FacetGroupRead, FacetSummary, FacetValueBatch,
    compile_facet_group_reads,
};
pub use facets::{
    FacetKind, FacetValue, FacetValueRead, FacetValueRow, compile_facet_summary,
    compile_facet_values,
};
pub use filters::listing_visibility;
pub use page::{
    CategoryCount, LexicalRows, MarketSummary, MarketSummaryRow, RowError, SearchRow, VisibleRows,
};
pub use structured::{compile_structured_lookup, read_structured_page};

use serde::{Deserialize, Deserializer, Serialize};

use crate::{Binding, CursorError, PagePlan, PagingRequest};

fn bounded_search_text(value: &str) -> &str {
    const MAX_SEARCH_CODE_POINTS: usize = 256;
    &value[..value
        .char_indices()
        .nth(MAX_SEARCH_CODE_POINTS)
        .map_or(value.len(), |(index, _)| index)]
}

#[derive(Debug, Clone, Deserialize)]
#[serde(remote = "Self", rename_all = "camelCase")]
pub struct LexicalRequest {
    #[serde(flatten)]
    pub paging: PagingRequest,
    pub status: Option<String>,
    pub category: Option<String>,
    #[serde(default)]
    pub categories: Vec<String>,
    pub tag: Option<String>,
    pub blueprint_id: Option<String>,
    pub language: Option<String>,
    pub market_activity: Option<MarketActivity>,
    pub price_min: Option<String>,
    pub price_max: Option<String>,
    pub price_currency: Option<String>,
    #[serde(default)]
    pub in_stock: bool,
    #[serde(default)]
    pub field_filters: Vec<FieldFilter>,
    #[serde(default)]
    pub reference_filters: Vec<ReferenceFilter>,
}

impl<'de> Deserialize<'de> for LexicalRequest {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Wire {
            // Read floats before flattening buffers them. In a build where another crate
            // turns on arbitrary_precision, that buffer represents decimals as maps.
            limit: Option<f64>,
            offset: Option<f64>,
            #[serde(flatten, with = "LexicalRequest")]
            rest: LexicalRequest,
        }

        let Wire {
            limit,
            offset,
            mut rest,
        } = Wire::deserialize(deserializer)?;
        rest.paging.limit = limit;
        rest.paging.offset = offset;
        Ok(rest)
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MarketActivity {
    Listings,
    Offers,
    Any,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldFilter {
    pub field_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceFilter {
    pub type_key: String,
    pub reference_id: String,
}

/// Output of the Discovery vocabulary stage. The SQL compiler does not
/// resolve policy, look up set codes, or normalize search text itself.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTerms {
    pub english: String,
    pub simple: String,
    pub expanded: bool,
    pub has_identity_text: bool,
}

/// The complete read shapes emitted for item search (not bulk cart or SQL fragments).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StatementKind {
    LexicalPage,
    LexicalTotal,
    CategoryCounts,
    FacetSummary,
    FieldFacetValues,
    ReferenceFacetValues,
    DimensionFacetValues,
    MarketDimensionFacetValues,
    StructuredPoint,
    MarketSummary,
    CorrectionTerms,
    CatalogOptions,
    ServedSetCodes,
    SemanticCandidates,
}

/// A fixed Discovery read and its request values. Only the planner crate can
/// construct or edit it; transports can read its SQL and bind its values.
///
/// ```compile_fail,E0451
/// use chase_sets_discovery_search_paging::lexical::Statement;
///
/// let _ = Statement { kind: None, sql: "SELECT 1".into(), bindings: vec![] };
/// ```
///
/// ```compile_fail,E0616
/// use chase_sets_discovery_search_paging::lexical::correction::lookup_statement;
///
/// let mut statement = lookup_statement("pika");
/// statement.sql = "SELECT 1".into();
/// ```
///
/// ```compile_fail,E0616
/// use chase_sets_discovery_search_paging::lexical::correction::lookup_statement;
///
/// let mut statement = lookup_statement("pika");
/// statement.bindings.clear();
/// ```
#[derive(Debug, Serialize)]
pub struct Statement {
    #[serde(skip)]
    pub(crate) kind: Option<StatementKind>,
    pub(crate) sql: String,
    pub(crate) bindings: Vec<Binding>,
}

impl Statement {
    pub fn kind(&self) -> Option<StatementKind> {
        self.kind
    }

    pub fn sql(&self) -> &str {
        &self.sql
    }

    pub fn bindings(&self) -> &[Binding] {
        &self.bindings
    }
}

#[derive(Debug, Serialize)]
pub struct LexicalPlan {
    pub page: PagePlan,
    pub list: Statement,
    #[serde(skip)]
    pub list_projection: LexicalListProjection,
    pub count: Option<Statement>,
    pub category_counts: Option<Statement>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LexicalRankTransport {
    Incumbent,
    PostgresText,
}

/// A lexical result layout is independent of whether the caller asks for a total.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LexicalListProjection {
    Ordinary,
    Ranked(LexicalRankTransport),
}

#[derive(Debug)]
pub enum PlanError {
    MissingTerms,
    InvalidCursor(CursorError),
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingTerms => f.write_str("lexical text requires prepared search terms"),
            Self::InvalidCursor(err) => write!(f, "{err}"),
        }
    }
}

impl std::error::Error for PlanError {}

fn active_terms<'a>(
    text: Option<&str>,
    terms: Option<&'a SearchTerms>,
) -> Result<Option<&'a SearchTerms>, PlanError> {
    match text.filter(|text| !text.is_empty()) {
        Some(_) => Ok(Some(terms.ok_or(PlanError::MissingTerms)?)),
        None => Ok(None),
    }
}

impl LexicalPlan {
    pub fn compile(
        request: &LexicalRequest,
        terms: Option<&SearchTerms>,
        protected_query: Option<&str>,
        allow_facets: bool,
    ) -> Result<Self, PlanError> {
        Self::compile_for_rank_transport(
            request,
            terms,
            protected_query,
            allow_facets,
            LexicalRankTransport::Incumbent,
        )
    }

    pub fn compile_for_rank_transport(
        request: &LexicalRequest,
        terms: Option<&SearchTerms>,
        protected_query: Option<&str>,
        allow_facets: bool,
        rank_transport: LexicalRankTransport,
    ) -> Result<Self, PlanError> {
        let text = request
            .paging
            .search
            .as_deref()
            .filter(|text| !text.is_empty());
        let active_terms = active_terms(text, terms)?;
        let filters = filters::build(
            request,
            active_terms,
            protected_query,
            filters::Scope::Items,
        );
        let where_base = format!("WHERE {}", filters.conditions.join(" AND "));
        let mut page = PagePlan::new(&request.paging, filters.bindings.len(), allow_facets)
            .map_err(PlanError::InvalidCursor)?;
        // Category choices ignore their own filter and the list-only protected
        // predicate, but keep the prepared vocabulary and other constraints.
        let category_counts = page.load_facets.then(|| {
            let filter = filters::build(request, active_terms, None, filters::Scope::CategoryCounts);
            Statement {
                kind: Some(StatementKind::CategoryCounts),
                // An item lists a category's slug once: the projection drops
                // repeated category ids, and a slug that is not blank belongs
                // to one category. The blank slug of categories from before
                // slugs existed can repeat, names no choice and is not counted.
                sql: format!(
                    "SELECT category_slug AS slug, COUNT(*)::integer AS count
                     FROM {}
                     CROSS JOIN LATERAL jsonb_array_elements_text(item.category_slugs) AS category_slug
                     WHERE {}
                     GROUP BY category_slug
                     HAVING category_slug <> ''
                     ORDER BY category_slug ASC",
                    filter.from,
                    filter.conditions.join(" AND "),
                ),
                bindings: filter.bindings,
            }
        });
        let count = page.load_total.then(|| Statement {
            kind: Some(StatementKind::LexicalTotal),
            sql: format!(
                "SELECT COUNT(*) AS count FROM {} {where_base}",
                filters.from
            ),
            bindings: filters.bindings.clone(),
        });
        let columns = search_item_columns(filters.selected_price);
        let mut bindings = filters.bindings;
        let mut conditions = filters.conditions;
        let (select, list_projection) = if let Some(exact) = page.exact_query_parameter {
            let terms = active_terms.expect("relevance has prepared text");
            bindings.push(Binding::Text(if terms.has_identity_text {
                text.expect("relevance has raw text").into()
            } else {
                String::new()
            }));
            let tier = exact_identity_tier_sql(exact);
            let query = filters::query_function(terms);
            let (english, simple) = filters.text_slots.expect("relevance has bound text");
            let english = format!("{query}('english', ${english})");
            let simple = format!("{query}('simple', ${simple})");
            conditions.clear();
            let printing = card_variant_column("candidate.catalog_item_id");
            let projection = match rank_transport {
                LexicalRankTransport::Incumbent => format!("*, {printing}"),
                LexicalRankTransport::PostgresText => {
                    // ORDER BY prefers the projected alias, so qualify the real
                    // column to keep numeric ordering; WHERE sees the input column.
                    page.order_by = page.ordering.order_by("candidate.search_rank");
                    format!(
                        "{ITEM_COLUMNS}, lowest_price_amount, lowest_price_currency_code, visible_quantity, updated_at, candidate.search_rank::text AS search_rank, search_base_match, search_title_identity, search_exact_tier, {printing}"
                    )
                }
            };
            let select = format!(
                "SELECT {projection} FROM (
                   SELECT *, {tier} AS search_exact_tier
                   FROM (
                     SELECT {columns}, (ts_rank(search_text, {english}) + ts_rank(search_text_simple, {simple})) AS search_rank, (search_text @@ {english} OR search_text_simple @@ {simple}) AS search_base_match, {} AS search_title_identity
                     FROM {} {where_base}
                     OFFSET 0
                   ) AS normalized
                 ) AS candidate",
                exact_identity_sql("title"),
                filters.from,
            );
            (select, LexicalListProjection::Ranked(rank_transport))
        } else {
            (
                format!(
                    "SELECT {columns}, {} FROM {}",
                    card_variant_column("discovery_search_items.catalog_item_id"),
                    filters.from,
                ),
                LexicalListProjection::Ordinary,
            )
        };
        if let Some(cursor) = &page.cursor_condition {
            conditions.push(cursor.clone());
        }
        let predicate = if conditions.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", conditions.join(" AND "))
        };
        bindings.extend_from_slice(&page.list_bindings);
        let list = Statement {
            kind: Some(StatementKind::LexicalPage),
            sql: format!(
                "{select}{predicate} ORDER BY {} {}",
                page.order_by, page.pagination
            ),
            bindings,
        };
        Ok(Self {
            page,
            list,
            list_projection,
            count,
            category_counts,
        })
    }
}

/// Read summaries only for the visible page, never the lookahead row.
pub fn market_summary_statement(
    request: &LexicalRequest,
    visible_ids: Vec<String>,
) -> Option<Statement> {
    market_summary_for_transport(request, visible_ids, false)
}

/// PostgreSQL binary clients read the hydrated decimal price as exact text.
/// Sorting and filtering still use the numeric selected-market subquery.
pub fn market_summary_statement_with_text_price(
    request: &LexicalRequest,
    visible_ids: Vec<String>,
) -> Option<Statement> {
    market_summary_for_transport(request, visible_ids, true)
}

fn market_summary_for_transport(
    request: &LexicalRequest,
    visible_ids: Vec<String>,
    text_market_price: bool,
) -> Option<Statement> {
    (!visible_ids.is_empty())
        .then(|| filters::market_summary(request, visible_ids, text_market_price))
}

const ITEM_COLUMNS: &str = "catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, blueprint_name, status, category_names, category_slugs, tags, image_urls, product_asset_sets, image_fallback";

// The same text as `read-model/card-variant.ts`, which explains the second lookup.
const CARD_VARIANT: &str = r#"(SELECT nullif(btrim(jsonb_path_query_first(printed.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') FROM discovery_search_items AS printed WHERE printed.catalog_item_id = "#;

/// The printing of each listed item. Every item read selects it last.
pub fn card_variant_column(catalog_item_id: &str) -> String {
    format!("{CARD_VARIANT}{catalog_item_id}) AS card_variant")
}

fn search_item_columns(selected_price: bool) -> String {
    let (market, quantity) = if selected_price {
        (
            "selected_market.",
            "selected_market.total_visible_quantity AS visible_quantity",
        )
    } else {
        ("", "visible_quantity")
    };
    format!(
        "{ITEM_COLUMNS}, {market}lowest_price_amount::text AS lowest_price_amount, {market}lowest_price_currency_code, {quantity}, updated_at"
    )
}

fn exact_identity_tier_sql(index: usize) -> String {
    let query = exact_identity_sql(&format!("${index}"));
    let title_subtitle = exact_identity_sql("title || ' ' || subtitle");
    format!(
        "CASE {query} WHEN '' THEN 0 WHEN search_title_identity THEN 1 WHEN CASE WHEN search_title_identity = '' OR starts_with({query}, search_title_identity || ' ') THEN {title_subtitle} END THEN 1 ELSE 0 END"
    )
}

fn exact_identity_sql(text: &str) -> String {
    const LATIN: &str = r"A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF";
    const MARKS: &str = r"\u0300-\u036F";
    const SEPARATORS: &str = r"\u0001-\u002F\u003A-\u0040\u005B-\u0060\u007B-\u00A9\u00AB-\u00B1\u00B4\u00B6-\u00B8\u00BB\u00BF\u00D7\u00F7\u2000-\u206F\u3000-\u3004\u3008-\u3020\u3030\u303D-\u303F\u309B\u309C\u30A0\u30FB\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65";
    format!(
        r#"lower(btrim(regexp_replace(regexp_replace(normalize({text}, NFD), '(?<=[{LATIN}])[{MARKS}]+', '', 'g'), '[{SEPARATORS}]+', ' ', 'g'), ' ') COLLATE "C")"#
    )
}

#[cfg(test)]
mod tests {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

    use super::*;

    fn request(raw: &str) -> LexicalRequest {
        serde_json::from_str(raw).unwrap()
    }

    #[test]
    fn item_search_kinds_identify_complete_reads_only() {
        use StatementKind as K;
        let plain = request(r#"{"includeTotal":true}"#);
        let plan = LexicalPlan::compile(&plain, None, None, true).unwrap();
        let summary = compile_facet_summary(&plain, None, &plan.page)
            .unwrap()
            .unwrap();
        assert_eq!(plan.list.kind(), Some(K::LexicalPage));
        assert_eq!(plan.count.unwrap().kind(), Some(K::LexicalTotal));
        assert_eq!(
            plan.category_counts.unwrap().kind(),
            Some(K::CategoryCounts)
        );
        assert_eq!(summary.kind(), Some(K::FacetSummary));

        let market = request(r#"{"inStock":true}"#);
        for (input, facet, expected) in [
            (&plain, FacetKind::Field, K::FieldFacetValues),
            (&plain, FacetKind::Reference, K::ReferenceFacetValues),
            (&plain, FacetKind::Dimension, K::DimensionFacetValues),
            (&market, FacetKind::Dimension, K::MarketDimensionFacetValues),
        ] {
            let read = compile_facet_values(input, None, facet, "group").unwrap();
            assert_eq!(read.statement.kind(), Some(expected));
        }
        let point = compile_structured_lookup(&request(r#"{"search":"OP01-001"}"#))
            .unwrap()
            .unwrap();
        assert_eq!(point.kind(), Some(K::StructuredPoint));
        assert_eq!(
            market_summary_statement(&plain, vec!["id".into()])
                .unwrap()
                .kind(),
            Some(K::MarketSummary)
        );
        assert_eq!(
            correction::lookup_statement("term").kind(),
            Some(K::CorrectionTerms)
        );
        assert_eq!(
            interpretation::catalog_options_statement().kind(),
            Some(K::CatalogOptions)
        );
        assert_eq!(
            semantic::compile(&plain, &[1.0; 1024], 1).unwrap().kind(),
            Some(K::SemanticCandidates)
        );

        assert_eq!(filters::facet_activity_source(&Vec::new(), 1).kind(), None);
        let items = serde_json::from_value(serde_json::json!([{
            "catalog_item_id":"id", "slug":"item", "title":"item", "blueprint_id":"blueprint",
            "image_urls":[], "product_asset_sets":[]
        }]))
        .unwrap();
        let preview = crate::bulk_cart::PreviewPage::new(items, None);
        assert_eq!(preview.schema_statement().unwrap().kind(), None);
    }

    #[test]
    fn decodes_flattened_paging_numbers_without_coercion() {
        let decoded =
            request(r#"{"search":"OP01-001","limit":2.9,"offset":18.75,"language":"ja"}"#);
        assert_eq!(decoded.paging.limit, Some(2.9));
        assert_eq!(decoded.paging.offset, Some(18.75));
        assert_eq!(decoded.language.as_deref(), Some("ja"));
        let point = compile_structured_lookup(&decoded).unwrap().unwrap();
        assert_eq!(point.bindings.last(), Some(&Binding::Bigint(2)));
        assert!(!point.sql.contains("OFFSET"));

        let absent = request(r#"{"limit":null}"#);
        assert_eq!(absent.paging.limit, None);
        assert_eq!(absent.paging.offset, None);
        for raw in [
            r#"{"limit":"2.9"}"#,
            r#"{"offset":false}"#,
            r#"{"limit":{"$serde_json::private::Number":"2.9"}}"#,
        ] {
            assert!(
                serde_json::from_str::<LexicalRequest>(raw).is_err(),
                "{raw}"
            );
        }
    }

    #[test]
    fn text_without_prepared_terms_refuses_to_compile() {
        let request = request(r#"{"search":"charizard"}"#);
        assert!(matches!(
            LexicalPlan::compile(&request, None, None, true),
            Err(PlanError::MissingTerms),
        ));
    }

    #[test]
    fn text_price_hydration_does_not_change_market_filters_or_sort_keys() {
        let request = request(
            r#"{"sort":"price_asc","dimensionFilters":[{"dimensionId":"form","optionId":"raw"}]}"#,
        );
        let ids = vec!["cat_a".into()];
        let regular = market_summary_statement(&request, ids.clone()).unwrap();
        let text = market_summary_statement_with_text_price(&request, ids).unwrap();
        let price = "THEN MIN(price_amount::numeric) ELSE NULL END AS lowest_price_amount";
        assert!(regular.sql.contains(price));
        assert_eq!(
            text.sql,
            regular.sql.replacen(
                price,
                "THEN MIN(price_amount::numeric) ELSE NULL END::text AS lowest_price_amount",
                1
            )
        );
        assert_eq!(regular.bindings, text.bindings);
        let list = LexicalPlan::compile(&request, None, None, false)
            .unwrap()
            .list;
        assert!(list.sql.contains(price));
        assert!(
            list.sql
                .contains("ORDER BY selected_market.lowest_price_amount ASC NULLS LAST")
        );
        assert!(market_summary_statement_with_text_price(&request, vec![]).is_none());
    }

    #[test]
    fn json_filters_decimal_bounds_and_paging_keep_types_out_of_the_parity_wire() {
        let request = request(
            r#"{"category":"cards","tag":"featured","priceMin":"0.0100","limit":2,"offset":8,"includeTotal":true}"#,
        );
        let plan = LexicalPlan::compile(&request, None, None, false).unwrap();
        assert_eq!(
            plan.list.bindings,
            [
                Binding::Text("active".into()),
                Binding::Jsonb(r#"["cards"]"#.into()),
                Binding::Jsonb(r#"["featured"]"#.into()),
                Binding::Numeric("0.0100".into()),
                Binding::Bigint(2),
                Binding::Bigint(8),
            ]
        );
        assert_eq!(
            serde_json::to_string(&plan.list.bindings).unwrap(),
            r#"["active","[\"cards\"]","[\"featured\"]","0.0100",2,8]"#
        );
        let count = plan.count.unwrap();
        assert_eq!(count.bindings, plan.list.bindings[..4]);
        assert!(plan.list.sql.ends_with("LIMIT $5 OFFSET $6"));
    }

    #[test]
    fn base_count_never_sees_exact_identity_or_lookahead() {
        let request =
            request(r#"{"search":"!?","includeTotal":true,"limit":2,"category":"cards"}"#);
        let terms = SearchTerms {
            english: "!?".into(),
            simple: "".into(),
            expanded: false,
            has_identity_text: false,
        };
        let plan = LexicalPlan::compile(&request, Some(&terms), Some("sv4"), true).unwrap();
        let count = plan.count.unwrap();
        assert_eq!(count.bindings.len(), 5);
        assert!(
            count
                .sql
                .ends_with("search_text_simple @@ to_tsquery('simple', $5)")
        );
        assert_eq!(count.bindings, plan.list.bindings[..5]);
        assert_eq!(plan.list.bindings[5], Binding::Text("".into()));
        assert_eq!(plan.list.bindings[6], Binding::Bigint(3));
        assert!(plan.list.sql.contains("normalize($6, NFD)"));
        assert!(plan.list.sql.ends_with("LIMIT $7"));
    }

    #[test]
    fn native_rank_text_changes_the_output_type_not_the_relevance_keyset() {
        let mut request = request(r#"{"search":"Pikachu","limit":20,"includeTotal":true}"#);
        let terms = SearchTerms {
            english: "pikachu".into(),
            simple: "pikachu".into(),
            expanded: false,
            has_identity_text: true,
        };
        for cursor in [
            None,
            Some(URL_SAFE_NO_PAD.encode(
                r#"{"v":2,"tier":1,"baseMatch":false,"rank":0.1,"id":"cat_1","title":"A"}"#,
            )),
        ] {
            let continuation = cursor.is_some();
            request.paging.cursor = cursor;
            let incumbent = LexicalPlan::compile(&request, Some(&terms), None, true).unwrap();
            let native = LexicalPlan::compile_for_rank_transport(
                &request,
                Some(&terms),
                None,
                true,
                LexicalRankTransport::PostgresText,
            )
            .unwrap();
            assert_eq!(
                incumbent.list_projection,
                LexicalListProjection::Ranked(LexicalRankTransport::Incumbent)
            );
            assert_eq!(
                native.list_projection,
                LexicalListProjection::Ranked(LexicalRankTransport::PostgresText)
            );
            assert_eq!(native.count.is_none(), continuation);
            assert!(incumbent.list.sql.starts_with("SELECT *, (SELECT nullif("));
            assert!(
                native
                    .list
                    .sql
                    .contains("candidate.search_rank::text AS search_rank, search_base_match")
            );
            assert!(
                native.list.sql.contains(
                    "ORDER BY search_exact_tier DESC, search_base_match DESC, candidate.search_rank DESC, title ASC, catalog_item_id ASC"
                )
            );
            assert_eq!(
                native.page.cursor_condition,
                incumbent.page.cursor_condition
            );
            assert_eq!(native.page.cursor_condition.is_some(), continuation);
            if let Some(predicate) = &native.page.cursor_condition {
                assert!(
                    native
                        .list
                        .sql
                        .contains(&format!(" WHERE {predicate} ORDER BY"))
                );
                assert!(native.list.bindings.contains(&Binding::Float4(0.1)));
            } else {
                assert!(native.count.is_some());
                assert!(native.category_counts.is_some());
            }
            assert_eq!(native.list.bindings, incumbent.list.bindings);
            assert_eq!(
                serde_json::to_value(native.count).unwrap(),
                serde_json::to_value(incumbent.count).unwrap()
            );
            assert_eq!(
                serde_json::to_value(native.category_counts).unwrap(),
                serde_json::to_value(incumbent.category_counts).unwrap()
            );
        }

        request.paging.cursor = None;
        request.paging.sort = Some("newest".into());
        let incumbent = LexicalPlan::compile(&request, Some(&terms), None, true).unwrap();
        let native = LexicalPlan::compile_for_rank_transport(
            &request,
            Some(&terms),
            None,
            true,
            LexicalRankTransport::PostgresText,
        )
        .unwrap();
        assert_eq!(native.list_projection, LexicalListProjection::Ordinary);
        assert_eq!(incumbent.list_projection, LexicalListProjection::Ordinary);
        assert_eq!(native.list.sql, incumbent.list.sql);
        assert_eq!(native.list.bindings, incumbent.list.bindings);
    }

    #[test]
    fn every_statement_gets_one_index_condition_per_field_and_reference_group() {
        let request = request(
            r#"{
           "includeTotal":true,
           "fieldFilters":[
             {"fieldId":" rarity ","value":" Rare "},
             {"fieldId":"rarity","value":"COMMON"},
             {"fieldId":"n\u00famero \ud83d\ude00","value":"1:a"}
           ],
           "referenceFilters":[{"typeKey":"set","referenceId":"Base"}],
           "dimensionFilters":[{"dimensionId":"finish","optionId":"Foil"}]
        }"#,
        );
        let plan = LexicalPlan::compile(&request, None, None, true).unwrap();
        let summary = compile_facet_summary(&request, None, &plan.page)
            .unwrap()
            .unwrap();
        // The id's length counts characters. A dimension group finds its items
        // by their list's key, and its options keep their case.
        let bindings = [
            Binding::Text("active".into()),
            Binding::TextArray(vec!["6:rarityrare".into(), "6:raritycommon".into()]),
            Binding::TextArray(vec!["8:n\u{fa}mero \u{1f600}1:a".into()]),
            Binding::TextArray(vec!["3:setbase".into()]),
            Binding::Text("finish".into()),
            Binding::TextArray(vec!["Foil".into()]),
        ];
        let count = plan.count.unwrap();
        let categories = plan.category_counts.unwrap();
        for (statement, column) in [
            (&plan.list, ""),
            (&count, ""),
            (&categories, "item."),
            (&summary, "item."),
        ] {
            assert!(statement.sql.contains(&format!(
                "discovery_search_facet_tokens({column}field_filter_values, 'fieldId', 'value') && $2::text[] AND \
                 discovery_search_facet_tokens({column}field_filter_values, 'fieldId', 'value') && $3::text[] AND \
                 discovery_search_facet_tokens({column}reference_filter_values, 'typeKey', 'referenceId') && $4::text[]"
            )));
            assert!(!statement.sql.contains(&format!(
                "discovery_search_facet_tokens({column}dimension_filter_values"
            )));
            for expected in [
                format!("{column}dimension_list_key = ANY(ARRAY("),
                "jsonb_array_elements(list.dimension_filter_values) AS facet(value)".to_owned(),
                "facet.value->>'dimensionId' = $5".to_owned(),
                "facet.value->>'optionId' = ANY($6::text[])".to_owned(),
            ] {
                assert!(statement.sql.contains(&expected), "{expected}");
            }
            assert_eq!(statement.bindings[..6], bindings);
        }
    }

    #[test]
    fn a_group_with_a_value_longer_than_the_index_keeps_compares_stored_elements() {
        // "6:rarity" and the value: 512 characters is the longest text the index holds.
        let compile = |length: usize| {
            let value = "\u{1f600}".repeat(length);
            let request = request(&format!(
                r#"{{"includeTotal":true,
                   "fieldFilters":[
                     {{"fieldId":"rarity","value":"rare"}},
                     {{"fieldId":"rarity","value":"{value}"}}
                   ],
                   "referenceFilters":[{{"typeKey":"set","referenceId":"base"}}]}}"#
            ));
            let plan = LexicalPlan::compile(&request, None, None, true).unwrap();
            (plan.list, value)
        };

        let (indexed, longest) = compile(504);
        assert!(!indexed.sql.contains("facet.value->>'fieldId' = $2"));
        assert_eq!(
            indexed.bindings[..3],
            [
                Binding::Text("active".into()),
                Binding::TextArray(vec!["6:rarityrare".into(), format!("6:rarity{longest}")]),
                Binding::TextArray(vec!["3:setbase".into()]),
            ]
        );

        let (compared, too_long) = compile(505);
        for expected in [
            "jsonb_array_elements(field_filter_values) AS facet(value)",
            "facet.value->>'fieldId' = $2",
            "facet.value->>'value' = ANY($3::text[])",
            "discovery_search_facet_tokens(reference_filter_values, 'typeKey', 'referenceId') && $4::text[]",
        ] {
            assert!(compared.sql.contains(expected), "{expected}");
        }
        assert!(
            !compared
                .sql
                .contains("discovery_search_facet_tokens(field_filter_values")
        );
        assert_eq!(
            compared.bindings[..4],
            [
                Binding::Text("active".into()),
                Binding::Text("rarity".into()),
                Binding::TextArray(vec!["rare".into(), too_long]),
                Binding::TextArray(vec!["3:setbase".into()]),
            ]
        );
    }

    #[test]
    fn selected_listing_visibility_needs_only_one_set_of_option_bindings() {
        let request = request(
            r#"{
           "sort":"price_asc","includeTotal":true,"marketActivity":"listings",
           "dimensionFilters":[{"dimensionId":"finish","optionId":"Foil"},{"dimensionId":"finish","optionId":"Foil"}]
        }"#,
        );
        let plan = LexicalPlan::compile(&request, None, None, false).unwrap();
        let count = plan.count.unwrap();
        assert_eq!(
            count.bindings,
            [
                Binding::Text("active".into()),
                Binding::Text("finish".into()),
                Binding::TextArray(vec!["Foil".into()]),
                Binding::Jsonb(r#"[{"dimensionId":"finish","optionId":"Foil"}]"#.into()),
            ]
        );
        assert!(count.sql.contains("listing.selected_options @> $4::jsonb"));
        assert!(
            count
                .sql
                .contains("account.seller_listing_availability_status = 'available'")
        );
        assert!(
            count
                .sql
                .contains("listing.product_measure_snapshot IS NOT NULL")
        );
        assert!(
            count
                .sql
                .contains("selected_market.active_listing_count > 0")
        );
    }
}
