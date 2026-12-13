//! The committed query contract shared by Discovery item search and bulk
//! cart preview. The host supplies the URI's raw query, without a fragment.

use serde::Serialize;

mod http;
mod outcome;
mod read;
pub use http::{ObservedSearch, SearchObservation, SearchResponse, read_search};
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
    pub in_stock: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sort: Option<String>,
    pub status: Status,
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

impl SearchRequest {
    pub fn from_query(query: &str) -> Self {
        let scalars = Scalars::new(query);
        let get = |name| scalars.get(name).filter(|value| !value.is_empty());
        let mut request = Self {
            search: get("search").map(|text| text.chars().take(MAX_SEARCH_CODE_POINTS).collect()),
            category: get("category"),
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
            in_stock: get("inStock").as_deref() == Some("true"),
            sort: get("sort"),
            status: Status::Active,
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
        // Hono's fast path scans literal keys before trying decoded keys.
        // A bare literal key counts as the empty value and still wins.
        let value = self
            .0
            .iter()
            .find(|(name, _)| *name == key)
            .or_else(|| {
                self.0
                    .iter()
                    .find(|(name, _)| name.contains(['%', '+']) && decode_scalar(name) == key)
            })?
            .1;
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
    fn literal_scalars_win_but_filter_entries_keep_order_and_duplicates() {
        let got = SearchRequest::from_query(concat!(
            "se%61rch=encoded&search=literal&search=later&statu%73=archived&",
            "reference.x=a&reference.x=b&field.color=+&field.=x&dimension.form=raw&%69nterpreted",
        ));
        assert_eq!(got.search.as_deref(), Some("literal"));
        assert_eq!(got.status, Status::Active);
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
            SearchRequest::from_query("se%61rch=encoded&search")
                .search
                .is_none()
        );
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
