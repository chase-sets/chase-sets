//! The committed query contract shared by Discovery item search and bulk
//! cart preview. The host supplies the URI's raw query, without a fragment.

use serde::Serialize;

mod http;
mod outcome;
mod read;
pub use http::{ItemSearch, ObservedSearch, SearchObservation, SearchResponse, read_search};
pub use outcome::{
    SearchActor, SearchOutcomePort, SearchSessionAppend, SearchSessionEvent, SearchSessionPayload,
    complete_item_search,
};
pub use read::SearchReadInput;

const MAX_SEARCH_CODE_POINTS: usize = 256;

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MarketActivity {
    Listings,
    Offers,
    Any,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Active,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldFilter {
    pub field_id: String,
    pub value: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceFilter {
    pub type_key: String,
    pub reference_id: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionFilter {
    pub dimension_id: String,
    pub option_id: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    /// Any of them, instead of the one above. Only agents name more than one.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blueprint_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub market_activity: Option<MarketActivity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_min: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_max: Option<String>,
    /// What the two are in. An item that is priced otherwise is found whatever its price.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_currency: Option<String>,
    pub in_stock: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort: Option<String>,
    /// A search that says none finds active items too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    // Missing, NaN and overflow are distinct on the transport boundary.
    // The existing retrieval policy applies the effective limits later.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub include_total: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interpreted: Option<bool>,
    pub field_filters: Vec<FieldFilter>,
    pub reference_filters: Vec<ReferenceFilter>,
    pub dimension_filters: Vec<DimensionFilter>,
}

/// What an agent looks for in the catalog.
#[derive(Debug, Default, PartialEq)]
pub struct AgentSearch {
    pub search: Option<String>,
    pub category: Option<String>,
    pub categories: Vec<String>,
    pub tag: Option<String>,
    pub blueprint_id: Option<String>,
    pub language: Option<String>,
    pub market_activity: Option<MarketActivity>,
    pub price_min: Option<String>,
    pub price_max: Option<String>,
    pub price_currency: Option<String>,
    pub sort: Option<String>,
    pub status: Option<Status>,
    pub limit: f64,
    pub offset: Option<f64>,
    pub cursor: Option<String>,
}

impl SearchRequest {
    /// As the catalog's UCP handler and its tools ask `searchItems`. The categories are `normalizeCategorySet`.
    pub fn from_agent(asked: AgentSearch) -> Self {
        let categories = asked.categories.iter();
        let categories = categories.map(|category| category.trim_matches(js_whitespace));
        let mut categories: Vec<_> = categories
            .filter(|category| !category.is_empty())
            .map(str::to_owned)
            .collect();
        // JavaScript's default sort compares UTF-16 code units, not scalars.
        categories.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        categories.dedup();
        Self {
            search: asked.search,
            category: asked.category,
            categories,
            tag: asked.tag,
            blueprint_id: asked.blueprint_id,
            language: asked.language,
            market_activity: asked.market_activity,
            price_min: asked.price_min,
            price_max: asked.price_max,
            price_currency: asked.price_currency,
            in_stock: false,
            sort: asked.sort,
            status: asked.status,
            limit: Some(asked.limit),
            offset: asked.offset,
            cursor: asked.cursor,
            include_total: true,
            interpreted: None,
            field_filters: vec![],
            reference_filters: vec![],
            dimension_filters: vec![],
        }
    }

    pub fn from_query(query: &str) -> Self {
        let scalars = Scalars::new(query);
        let get = |name| scalars.get(name).filter(|value| !value.is_empty());
        let mut request = Self {
            search: get("search").map(|text| text.chars().take(MAX_SEARCH_CODE_POINTS).collect()),
            category: get("category"),
            categories: vec![],
            tag: get("tag"),
            blueprint_id: get("blueprintId"),
            language: get("language"),
            market_activity: match get("marketActivity").as_deref() {
                Some("listings") => Some(MarketActivity::Listings),
                Some("offers") => Some(MarketActivity::Offers),
                Some("any") => Some(MarketActivity::Any),
                _ => None,
            },
            price_min: get("priceMin").and_then(price),
            price_max: get("priceMax").and_then(price),
            price_currency: None,
            in_stock: get("inStock").as_deref() == Some("true"),
            sort: get("sort"),
            status: Some(Status::Active),
            limit: get("limit").as_deref().map(decimal_prefix),
            offset: get("offset").as_deref().map(decimal_prefix),
            cursor: get("cursor"),
            include_total: get("includeTotal").as_deref() == Some("true"),
            interpreted: None,
            field_filters: vec![],
            reference_filters: vec![],
            dimension_filters: vec![],
        };
        // The incumbent uses WHATWG URLSearchParams, not the scalar Hono
        // lookup, for repeated filters and the interpreted presence signal.
        for (key, value) in form_urlencoded::parse(query.as_bytes()) {
            if key == "interpreted" {
                request.interpreted = Some(true);
            } else if !value.is_empty() {
                match key.split_once('.') {
                    Some(("field", field_id)) if !field_id.is_empty() => {
                        request.field_filters.push(FieldFilter {
                            field_id: field_id.into(),
                            value: value.into_owned(),
                        });
                    }
                    Some(("reference", type_key)) if !type_key.is_empty() => {
                        request.reference_filters.push(ReferenceFilter {
                            type_key: type_key.into(),
                            reference_id: value.into_owned(),
                        });
                    }
                    Some(("dimension", dimension_id)) if !dimension_id.is_empty() => {
                        request.dimension_filters.push(DimensionFilter {
                            dimension_id: dimension_id.into(),
                            option_id: value.into_owned(),
                        });
                    }
                    _ => {}
                }
            }
        }
        request
    }
}

fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}' |
        '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' |
        '\u{3000}' | '\u{FEFF}')
}

fn price(value: String) -> Option<String> {
    let value = value.trim_matches(js_whitespace);
    let (whole, fraction) = value
        .split_once('.')
        .map_or((value, None), |(w, f)| (w, Some(f)));
    if whole.is_empty()
        || !whole.bytes().all(|c| c.is_ascii_digit())
        || (whole.len() > 1 && whole.starts_with('0'))
        || fraction
            .is_some_and(|f| !(1..=2).contains(&f.len()) || !f.bytes().all(|c| c.is_ascii_digit()))
    {
        return None;
    }
    Some(value.into())
}

fn decimal_prefix(value: &str) -> f64 {
    let value = value.trim_start_matches(js_whitespace);
    let sign = usize::from(value.starts_with(['-', '+']));
    let digits = value.as_bytes()[sign..]
        .iter()
        .take_while(|c| c.is_ascii_digit())
        .count();
    if digits == 0 {
        return f64::NAN;
    }
    value[..sign + digits].parse().unwrap_or(f64::NAN)
}

struct Scalars<'a>(Vec<(&'a str, &'a str)>);

impl<'a> Scalars<'a> {
    fn new(query: &'a str) -> Self {
        Self(
            query
                .split('&')
                .map(|pair| pair.split_once('=').unwrap_or((pair, "")))
                .collect(),
        )
    }

    fn get(&self, key: &str) -> Option<String> {
        // Hono takes the first name that decodes to the key. A bare name counts
        // as the empty value and still wins.
        let named = |(name, _): &&(&str, &str)| decode_scalar(name) == key;
        let (_, value) = self.0.iter().find(named)?;
        Some(decode_scalar(value))
    }
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_byte(bytes: &[u8]) -> Option<u8> {
    match bytes {
        [b'%', a, b, ..] => Some(hex(*a)? * 16 + hex(*b)?),
        _ => None,
    }
}

fn decode_scalar(value: &str) -> String {
    let mut out = Vec::with_capacity(value.len());
    let bytes = value.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if let Some(byte) = percent_byte(&bytes[index..]) {
            let start = index;
            let mut decoded = vec![byte];
            index += 3;
            while let Some(byte) = percent_byte(&bytes[index..]) {
                decoded.push(byte);
                index += 3;
            }
            // The fallback decodes whole contiguous escape runs. If any
            // byte in one run is malformed UTF-8, Hono preserves that run.
            if std::str::from_utf8(&decoded).is_ok() {
                out.extend(decoded);
            } else {
                out.extend_from_slice(&bytes[start..index]);
            }
        } else {
            out.push(if bytes[index] == b'+' {
                b' '
            } else {
                bytes[index]
            });
            index += 1;
        }
    }
    String::from_utf8(out).expect("raw UTF-8 and decoded runs are valid")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_scalars_win_and_filter_entries_keep_order_and_duplicates() {
        let got = SearchRequest::from_query(concat!(
            "se%61rch=encoded&search=literal&search=later&statu%73=archived&",
            "reference.x=a&reference.x=b&field.color=+&field.=x&dimension.form=raw&%69nterpreted",
        ));
        assert_eq!(got.search.as_deref(), Some("encoded"));
        assert_eq!(got.status, Some(Status::Active));
        assert_eq!(got.interpreted, Some(true));
        assert_eq!(
            got.field_filters,
            [FieldFilter {
                field_id: "color".into(),
                value: " ".into()
            }]
        );
        assert_eq!(
            got.reference_filters
                .iter()
                .map(|entry| entry.reference_id.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert_eq!(got.dimension_filters[0].option_id, "raw");
        assert!(
            SearchRequest::from_query("se%61rch&search=literal")
                .search
                .is_none()
        );
    }

    #[test]
    fn an_agent_names_several_categories_and_a_currency_and_gets_them_as_the_incumbent_reads_them()
    {
        let asked = AgentSearch {
            search: Some("x".repeat(300)),
            categories: [
                "\u{E000}",
                "  sports  ",
                "\u{10437}",
                "",
                "sports",
                "\u{FEFF}",
            ]
            .map(str::to_owned)
            .into(),
            price_max: Some("25.00".into()),
            price_currency: Some("CAD".into()),
            limit: 3.0,
            cursor: Some("next".into()),
            ..AgentSearch::default()
        };
        let request = SearchRequest::from_agent(asked);
        // By UTF-16 code units, in which a pair comes before a private character.
        assert_eq!(request.categories, ["sports", "\u{10437}", "\u{E000}"]);
        let (read, interpreted) = request.into_raw_read();
        assert_eq!(interpreted, None);
        assert_eq!((read.status, read.category), (None, None));
        assert_eq!(read.categories.len(), 3);
        assert_eq!(read.price_currency.as_deref(), Some("CAD"));
        assert_eq!(read.price_max.as_deref(), Some("25.00"));
        assert!(read.paging.include_total);
        assert_eq!(read.paging.limit, Some(3.0));
        assert_eq!(read.paging.cursor.as_deref(), Some("next"));
        // The search itself takes as much of a text as it looks at.
        assert_eq!(read.paging.search.map(|text| text.len()), Some(300));
    }

    #[test]
    fn an_agent_that_calls_a_tool_gets_a_category_an_order_and_a_place_to_begin() {
        let asked = AgentSearch {
            category: Some("Cards".into()),
            market_activity: Some(MarketActivity::Offers),
            sort: Some("newest".into()),
            status: Some(Status::Active),
            limit: 10.0,
            offset: Some(20.0),
            ..AgentSearch::default()
        };
        let request = SearchRequest::from_agent(asked);
        assert_eq!(request.category.as_deref(), Some("Cards"));
        assert_eq!(request.market_activity, Some(MarketActivity::Offers));
        assert_eq!(request.sort.as_deref(), Some("newest"));
        assert_eq!(request.status, Some(Status::Active));
        assert_eq!((request.limit, request.offset), (Some(10.0), Some(20.0)));
    }

    #[test]
    fn malformed_scalar_and_filter_escapes_have_distinct_results() {
        let got = SearchRequest::from_query("search=%41%FF+%E2%82%AC%oops&field.term=%41%FF");
        assert_eq!(got.search.as_deref(), Some("%41%FF €%oops"));
        assert_eq!(got.field_filters[0].value, "A\u{FFFD}");
    }

    #[test]
    fn javascript_number_prices_and_unicode_cutoff_survive_the_handoff() {
        let got = SearchRequest::from_query(&format!(
            "search={}&limit=%EF%BB%BF-0x10&offset=+no&priceMin=%EF%BB%BF0.00%20&priceMax=01&inStock=True&includeTotal=true",
            "𐐷".repeat(257),
        ));
        assert_eq!(got.search.unwrap().chars().count(), 256);
        assert_eq!(got.limit.unwrap().to_bits(), (-0.0_f64).to_bits());
        assert!(got.offset.unwrap().is_nan());
        assert_eq!(got.price_min.as_deref(), Some("0.00"));
        assert_eq!(got.price_max, None);
        assert!(!got.in_stock);
        assert!(got.include_total);
        assert!(decimal_prefix(&"9".repeat(400)).is_infinite());
    }
}
