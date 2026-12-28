//! Paging for the Discovery lexical read: a typed continuation and a bound
//! suffix to the list query, with count and facet decisions kept separate.

pub mod bulk_cart;
mod cursor;
pub mod lexical;

use cursor::Cursor;
pub use cursor::CursorRow;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagingRequest {
    pub search: Option<String>,
    pub sort: Option<String>,
    pub limit: Option<f64>,
    pub offset: Option<f64>,
    pub cursor: Option<String>,
    #[serde(default)]
    pub include_total: bool,
    #[serde(default)]
    pub dimension_filters: Vec<DimensionFilter>,
}

impl PagingRequest {
    pub fn cursor_state(&self) -> Result<CursorState, CursorError> {
        self.classify_cursor(Ordering::of(self))
            .map(|(state, _)| state)
    }

    fn classify_cursor(
        &self,
        ordering: Ordering,
    ) -> Result<(CursorState, Option<Cursor>), CursorError> {
        let raw = self.cursor.as_deref().filter(|raw| !raw.is_empty());
        let cursor = raw
            .map(|raw| cursor::decode(raw, ordering))
            .transpose()?
            .flatten();
        let state = match (raw, cursor.as_ref()) {
            (_, Some(_)) => CursorState::Cursor,
            (Some(_), None) => CursorState::Restarted,
            (None, None) => CursorState::Fresh,
        };
        Ok((state, cursor))
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionFilter {
    pub dimension_id: String,
    pub option_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CursorState {
    Fresh,
    Cursor,
    Restarted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ordering {
    Relevance,
    TitleAsc,
    TitleDesc,
    Newest,
    PriceAsc { selected: bool },
    PriceDesc { selected: bool },
}

impl Ordering {
    fn of(request: &PagingRequest) -> Self {
        let selected = || {
            request.dimension_filters.iter().any(|filter| {
                !filter.dimension_id.trim_matches(js_whitespace).is_empty()
                    && !filter.option_id.trim_matches(js_whitespace).is_empty()
            })
        };
        match request.sort.as_deref() {
            Some("title_asc") => Self::TitleAsc,
            Some("title_desc") => Self::TitleDesc,
            Some("newest") => Self::Newest,
            Some("price_asc") => Self::PriceAsc {
                selected: selected(),
            },
            Some("price_desc") => Self::PriceDesc {
                selected: selected(),
            },
            _ if request
                .search
                .as_ref()
                .is_some_and(|search| !search.is_empty()) =>
            {
                Self::Relevance
            }
            _ => Self::TitleAsc,
        }
    }

    fn selected_price(self) -> bool {
        matches!(
            self,
            Self::PriceAsc { selected: true } | Self::PriceDesc { selected: true }
        )
    }

    fn price_column(self) -> &'static str {
        if self.selected_price() {
            "selected_market.lowest_price_amount"
        } else {
            "lowest_price_amount"
        }
    }

    fn order_by(self, relevance_rank: &str) -> String {
        match self {
            Self::Relevance => format!(
                "search_exact_tier DESC, search_base_match DESC, {relevance_rank} DESC, title ASC, catalog_item_id ASC"
            ),
            Self::TitleAsc => "title ASC, catalog_item_id ASC".into(),
            Self::TitleDesc => "title DESC, catalog_item_id DESC".into(),
            Self::Newest => "updated_at DESC, catalog_item_id DESC".into(),
            Self::PriceAsc { .. } => format!(
                "{} ASC NULLS LAST, catalog_item_id ASC",
                self.price_column()
            ),
            Self::PriceDesc { .. } => format!(
                "{} DESC NULLS LAST, catalog_item_id DESC",
                self.price_column()
            ),
        }
    }
}

/// Retain PostgreSQL parameter intent without changing the value-only parity
/// wire. A future native adapter must check prepared parameter types; it
/// cannot assume every serialized string is a PostgreSQL text parameter.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Binding {
    Text(String),
    TextArray(Vec<String>),
    Numeric(String),
    Jsonb(String),
    TimestampTz(String),
    Halfvec(String),
    Integer(i32),
    Bigint(i64),
    Float4(f64),
    Float8(f64),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PagePlan {
    #[serde(skip)]
    ordering: Ordering,
    pub cursor_state: CursorState,
    pub order_by: String,
    pub cursor_condition: Option<String>,
    pub exact_query_parameter: Option<usize>,
    pub pagination: String,
    /// Append after the base filter and the optional exact-relevance binding.
    pub list_bindings: Vec<Binding>,
    pub limit: usize,
    pub offset: Option<usize>,
    pub load_total: bool,
    pub load_facets: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct CursorError;

impl std::fmt::Display for CursorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("legacy cursor field cannot be converted to text")
    }
}

impl std::error::Error for CursorError {}

impl PagePlan {
    /// The base filter comes from the owning read. Relevance reserves one
    /// extra list-only binding for the exact-identity tier before keyset args.
    pub fn new(
        request: &PagingRequest,
        base_parameter_count: usize,
        allow_facets: bool,
    ) -> Result<Self, CursorError> {
        let ordering = Ordering::of(request);
        let (cursor_state, cursor) = request.classify_cursor(ordering)?;
        let exact_query_parameter =
            (ordering == Ordering::Relevance).then_some(base_parameter_count + 1);
        let first = base_parameter_count + usize::from(exact_query_parameter.is_some()) + 1;
        let (cursor_condition, mut list_bindings) = cursor.map_or((None, vec![]), |cursor| {
            let (condition, bindings) = keyset(ordering, cursor, first);
            (Some(condition), bindings)
        });
        let limit = clamp(request.limit, 50, 1, 200);
        let offset = if cursor_state == CursorState::Restarted {
            0
        } else {
            clamp(request.offset, 0, 0, 1_000)
        };
        let next = first + list_bindings.len();
        let pagination = if offset > 0 {
            list_bindings.extend([
                Binding::Bigint(limit as i64),
                Binding::Bigint(offset as i64),
            ]);
            format!("LIMIT ${next} OFFSET ${}", next + 1)
        } else {
            list_bindings.push(Binding::Bigint(limit as i64 + 1));
            format!("LIMIT ${next}")
        };
        Ok(Self {
            ordering,
            cursor_state,
            order_by: ordering.order_by("search_rank"),
            cursor_condition,
            exact_query_parameter,
            pagination,
            list_bindings,
            limit,
            offset: (offset > 0).then_some(offset),
            load_total: cursor_state != CursorState::Cursor
                && (request.include_total || offset > 0),
            load_facets: cursor_state != CursorState::Cursor && allow_facets,
        })
    }

    pub fn visible_count(&self, returned: usize) -> usize {
        if self.offset.is_some() {
            returned
        } else {
            returned.min(self.limit)
        }
    }

    pub fn next_cursor(&self, returned: usize, last_visible: &CursorRow) -> Option<String> {
        (self.offset.is_none() && returned > self.limit)
            .then(|| cursor::encode(last_visible, self.ordering))
    }
}

fn keyset(ordering: Ordering, cursor: Cursor, first: usize) -> (String, Vec<Binding>) {
    use Binding::{Float4, Integer, Numeric, Text, TimestampTz};
    match cursor {
        Cursor::Relevance {
            tier,
            base_match,
            rank,
            title,
            id,
        } => {
            let descending = "(search_exact_tier, search_base_match::integer, search_rank)";
            let values = format!(
                "(${first}::integer, ${}::integer, ${}::real)",
                first + 1,
                first + 2
            );
            (
                format!(
                    "({descending} < {values} OR ({descending} = {values} AND (title, catalog_item_id) > (${}, ${})))",
                    first + 3,
                    first + 4
                ),
                vec![
                    Integer(i32::from(tier)),
                    Integer(i32::from(base_match)),
                    Float4(rank),
                    Text(title),
                    Text(id),
                ],
            )
        }
        Cursor::Keyset {
            id,
            title,
            updated_at,
            lowest_price_amount,
        } => match ordering {
            Ordering::Newest => (
                format!(
                    "(updated_at, catalog_item_id) < (${first}::timestamptz, ${})",
                    first + 1
                ),
                vec![TimestampTz(updated_at), Text(id)],
            ),
            Ordering::PriceAsc { .. } | Ordering::PriceDesc { .. } => {
                let column = ordering.price_column();
                let op = if matches!(ordering, Ordering::PriceAsc { .. }) {
                    ">"
                } else {
                    "<"
                };
                match lowest_price_amount {
                    None => (
                        format!("{column} IS NULL AND catalog_item_id {op} ${first}"),
                        vec![Text(id)],
                    ),
                    Some(amount) => (
                        format!(
                            "({column} {op} ${first}::numeric OR ({column} = ${first}::numeric AND catalog_item_id {op} ${}) OR {column} IS NULL)",
                            first + 1
                        ),
                        vec![Numeric(amount), Text(id)],
                    ),
                }
            }
            Ordering::TitleAsc | Ordering::TitleDesc => {
                let op = if ordering == Ordering::TitleAsc {
                    ">"
                } else {
                    "<"
                };
                (
                    format!("(title, catalog_item_id) {op} (${first}, ${})", first + 1),
                    vec![Text(title), Text(id)],
                )
            }
            Ordering::Relevance => unreachable!("relevance accepts only a complete ranking tuple"),
        },
    }
}

fn clamp(value: Option<f64>, default: usize, min: usize, max: usize) -> usize {
    value
        .filter(|value| value.is_finite())
        .map_or(default, |value| {
            value.trunc().clamp(min as f64, max as f64) as usize
        })
}

fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}' |
        '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' |
        '\u{3000}' | '\u{FEFF}')
}

#[cfg(test)]
mod tests {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};

    use super::*;

    fn params(raw: &str) -> PagingRequest {
        serde_json::from_str(raw).unwrap()
    }

    #[test]
    fn relevance_binds_the_descending_rank_before_the_ascending_tie() {
        let mut request =
            params(r#"{"search":"Pikachu","offset":0,"limit":20,"includeTotal":true}"#);
        request.cursor =
            Some(URL_SAFE_NO_PAD.encode(
                r#"{"v":2,"tier":1,"baseMatch":false,"rank":0.5,"id":"cat_1","title":"A"}"#,
            ));
        let plan = PagePlan::new(&request, 3, true).unwrap();
        assert_eq!(plan.cursor_state, CursorState::Cursor);
        assert_eq!(plan.exact_query_parameter, Some(4));
        assert_eq!(plan.pagination, "LIMIT $10");
        assert!(
            plan.cursor_condition
                .unwrap()
                .ends_with("(title, catalog_item_id) > ($8, $9)))")
        );
        assert_eq!(
            plan.list_bindings,
            [
                Binding::Integer(1),
                Binding::Integer(0),
                Binding::Float4(0.5),
                Binding::Text("A".into()),
                Binding::Text("cat_1".into()),
                Binding::Bigint(21)
            ]
        );
        assert!(!plan.load_total && !plan.load_facets);
    }

    #[test]
    fn selected_price_refuses_the_old_version_before_applying_offset() {
        let mut request = params(
            r#"{"sort":"price_desc","limit":1,"offset":9,"includeTotal":true,"dimensionFilters":[{"dimensionId":"form","optionId":"raw"}]}"#,
        );
        request.cursor = Some(URL_SAFE_NO_PAD.encode(r#"{"id":"old","lowestPriceAmount":"3.25"}"#));
        let plan = PagePlan::new(&request, 4, true).unwrap();
        assert_eq!(plan.cursor_state, CursorState::Restarted);
        assert_eq!(plan.offset, None);
        assert!(plan.cursor_condition.is_none() && plan.load_total && plan.load_facets);

        request.cursor =
            Some(URL_SAFE_NO_PAD.encode(r#"{"pv":2,"id":"cat_1","lowestPriceAmount":null}"#));
        let plan = PagePlan::new(&request, 4, true).unwrap();
        assert_eq!(plan.cursor_state, CursorState::Cursor);
        assert_eq!(plan.offset, Some(9));
        assert_eq!(
            plan.cursor_condition.as_deref(),
            Some("selected_market.lowest_price_amount IS NULL AND catalog_item_id < $5")
        );
        assert!(!plan.load_total && !plan.load_facets);
    }

    #[test]
    fn date_and_decimal_cursors_keep_exact_wire_values_and_distinct_parameter_types() {
        let mut request = params(r#"{"sort":"newest","limit":2}"#);
        request.cursor = Some(
            URL_SAFE_NO_PAD.encode(r#"{"id":"cat_1","updatedAt":"2026-01-02T03:04:05.123Z"}"#),
        );
        let newest = PagePlan::new(&request, 1, true).unwrap();
        assert_eq!(
            newest.list_bindings,
            [
                Binding::TimestampTz("2026-01-02T03:04:05.123Z".into()),
                Binding::Text("cat_1".into()),
                Binding::Bigint(3),
            ]
        );
        assert_eq!(
            serde_json::to_string(&newest.list_bindings).unwrap(),
            r#"["2026-01-02T03:04:05.123Z","cat_1",3]"#
        );

        request.sort = Some("price_asc".into());
        request.cursor = Some(
            URL_SAFE_NO_PAD.encode(r#"{"id":"cat_1","lowestPriceAmount":"9007199254740993.01"}"#),
        );
        let priced = PagePlan::new(&request, 1, true).unwrap();
        assert_eq!(
            priced.list_bindings,
            [
                Binding::Numeric("9007199254740993.01".into()),
                Binding::Text("cat_1".into()),
                Binding::Bigint(3),
            ]
        );
        assert_eq!(
            serde_json::to_string(&priced.list_bindings).unwrap(),
            r#"["9007199254740993.01","cat_1",3]"#
        );
    }

    #[test]
    fn legacy_base64_and_json_coercions_are_not_cursor_restarts() {
        let mut request = PagingRequest::default();
        let opaque = URL_SAFE_NO_PAD.encode(br#"{"title":"\ud800","id":1e400}"#);
        request.cursor = Some(format!(" {opaque}=ignored suffix"));
        let plan = PagePlan::new(&request, 1, true).unwrap();
        assert_eq!(plan.cursor_state, CursorState::Cursor);
        assert_eq!(
            plan.list_bindings[..2],
            [
                Binding::Text("\u{fffd}".into()),
                Binding::Text("Infinity".into())
            ]
        );
        request.cursor = Some(URL_SAFE_NO_PAD.encode(r#"{"id":{"toString":null}}"#));
        assert!(matches!(PagePlan::new(&request, 1, true), Err(CursorError)));
    }

    #[test]
    fn a_cursor_field_of_any_kind_becomes_the_text_javascript_makes_of_it() {
        let first = |json: &str| {
            let mut request = PagingRequest::default();
            request.cursor = Some(URL_SAFE_NO_PAD.encode(json));
            let plan = PagePlan::new(&request, 1, true).unwrap();
            match (plan.cursor_state, plan.list_bindings.into_iter().next()) {
                (CursorState::Cursor, Some(Binding::Text(title))) => Some(title),
                _ => None,
            }
        };
        for (json, title) in [
            (r#" {"title":[1,[null,-2.50],true,"a"]} "#, "1,,-2.5,true,a"),
            (
                r#"{"title":{"$serde_json::private::Number":"1"}}"#,
                "[object Object]",
            ),
            (
                r#"{"title":123456789012345678901234}"#,
                "1.2345678901234568e+23",
            ),
            (r#"{"title":-1e400}"#, "-Infinity"),
            (r#"{"title":"a","\u0074itle":"b"}"#, "b"),
        ] {
            assert_eq!(first(json).as_deref(), Some(title), "{json}");
        }
        assert_eq!(first(r#"["title"]"#), None);
        assert_eq!(first(r#"{"title":"a"} b"#), None);
        let nested = |depth| format!(r#"{{"title":{}{}}}"#, "[".repeat(depth), "]".repeat(depth));
        assert_eq!(first(&nested(126)).as_deref(), Some(""));
        assert_eq!(first(&nested(127)), None);
        assert_eq!(first(&nested(100_000)), None);
    }

    #[test]
    fn only_keyset_lookahead_encodes_the_last_visible_row() {
        let row = CursorRow {
            id: "cat_1".into(),
            title: "A".into(),
            updated_at: "2026-01-02T03:04:05.123Z".into(),
            rank: Some(1e-7),
            tier: Some(0.0),
            base_match: None,
            lowest_price_amount: None,
        };
        let request = params(r#"{"search":"a","limit":1}"#);
        let plan = PagePlan::new(&request, 3, true).unwrap();
        assert!(plan.next_cursor(1, &row).is_none());
        let next = URL_SAFE_NO_PAD
            .decode(plan.next_cursor(2, &row).unwrap())
            .unwrap();
        assert_eq!(next, br#"{"v":2,"id":"cat_1","title":"A","updatedAt":"2026-01-02T03:04:05.123Z","rank":1e-7,"baseMatch":false,"tier":0,"lowestPriceAmount":null}"#);
        let offset_plan = PagePlan::new(&params(r#"{"limit":1,"offset":5}"#), 1, true).unwrap();
        assert_eq!(offset_plan.visible_count(2), 2);
        assert!(offset_plan.next_cursor(2, &row).is_none());
    }
}
