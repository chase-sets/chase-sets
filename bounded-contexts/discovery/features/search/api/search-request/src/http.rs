use std::cmp::Ordering;

use chase_sets_discovery_search_paging::{
    CursorState,
    lexical::{
        LexicalQueryPort, LexicalReadError, LexicalRequest, SearchPage, SearchRow,
        recovery::{AppliedInterpretation, RecoveryQueryPort},
        retrieve::{RetrievalMode, SearchOptions, SearchResult, retrieve_search},
        semantic::{QueryEmbeddingPort, SemanticQueryPort},
        text::{ServedSetCodes, TextPreparer, normalize_identity_text},
    },
};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{DimensionFilter, FieldFilter, MarketActivity, ReferenceFilter, SearchRequest, Status};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResponse {
    #[serde(flatten)]
    page: SearchPage,
    count: usize,
    retrieval_mode: RetrievalMode,
    lexical_count: Option<f64>,
    #[serde(flatten)]
    identity: SearchIdentity,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor_restarted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    interpretation: Option<AppliedInterpretation>,
}

impl SearchResponse {
    fn from_result(result: SearchResult, identity: SearchIdentity) -> Self {
        Self {
            count: result.page.lexical.items.len(),
            page: result.page,
            retrieval_mode: result.retrieval_mode,
            lexical_count: result.lexical_count,
            identity,
            cursor_restarted: (result.cursor_state == CursorState::Restarted).then_some(true),
            interpretation: result.interpretation,
        }
    }

    /// The items of the page, for who would rather move them than copy them. None are left.
    pub fn take_items(&mut self) -> Vec<SearchRow> {
        std::mem::take(&mut self.page.lexical.items)
    }
}

/// Bounded fields of the incumbent query signal. The host supplies timings,
/// embedding observations and the sink. This never carries raw query text,
/// filter values, actor information, or an error message.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchObservation {
    #[serde(flatten)]
    identity: SearchIdentity,
    pub filter_state: String,
    pub sort_order: &'static str,
    pub cursor_state: CursorState,
    pub result_count: Option<usize>,
    pub total: Option<f64>,
    pub zero_results: Option<bool>,
    pub lexical_zero: Option<bool>,
    pub interpretation: &'static str,
    pub retrieval_mode: Option<RetrievalMode>,
    pub outcome: &'static str,
}

pub struct ObservedSearch<E> {
    pub response: Result<SearchResponse, LexicalReadError<E>>,
    pub observation: Option<SearchObservation>,
}

/// One GET item search: what it asks for, and what it is known by.
pub struct ItemSearch {
    /// Retrieval must see the original cursor and offset to distinguish a
    /// restart from a fresh request. The identity hashes only the filters.
    request: LexicalRequest,
    interpreted: bool,
    identity: SearchIdentity,
    filter_state: String,
    sort_order: &'static str,
}

impl ItemSearch {
    pub fn from_query(raw_query: &str) -> Self {
        let request = SearchRequest::from_query(raw_query);
        let identity = SearchIdentity::of(&request);
        let (filter_state, sort_order) = observation_dimensions(&request);
        let (request, interpreted) = request.into_raw_read();
        Self {
            request,
            interpreted: interpreted.unwrap_or(false),
            identity,
            filter_state,
            sort_order,
        }
    }

    /// Prepare the response and its query signal without changing host
    /// routing, cancellation, or search-outcome publication.
    pub async fn read<P, T>(
        &self,
        port: &P,
        text: &TextPreparer<'_, T>,
        embedding: Option<&impl QueryEmbeddingPort>,
        rescue_enabled: bool,
        collate: impl Fn(&str, &str) -> Ordering + Send + Sync,
    ) -> ObservedSearch<<P as LexicalQueryPort>::Error>
    where
        P: RecoveryQueryPort + SemanticQueryPort,
        T: ServedSetCodes<Error = <P as LexicalQueryPort>::Error>,
    {
        let mut lexical_zero = None;
        let result = retrieve_search(
            port,
            text,
            embedding,
            &self.request,
            SearchOptions {
                interpreted: self.interpreted,
                rescue_enabled,
            },
            collate,
            |zero| lexical_zero = Some(zero),
        )
        .await;
        let observation = self.observe(result.as_ref().ok(), lexical_zero);
        ObservedSearch {
            response: result
                .map(|result| SearchResponse::from_result(result, self.identity.clone())),
            observation,
        }
    }

    /// The signal of a search that failed before anything was read.
    pub fn unread(&self) -> Option<SearchObservation> {
        self.observe(None, None)
    }

    fn observe(
        &self,
        answer: Option<&SearchResult>,
        lexical_zero: Option<bool>,
    ) -> Option<SearchObservation> {
        // The incumbent also cannot record a signal when its error-path cursor
        // classifier fails. That failure must not replace the real read error.
        let cursor_state = match answer {
            Some(answer) => answer.cursor_state,
            None => self.request.paging.cursor_state().ok()?,
        };
        let count = answer.map(|answer| answer.page.lexical.items.len());
        Some(SearchObservation {
            identity: self.identity.clone(),
            filter_state: self.filter_state.clone(),
            sort_order: self.sort_order,
            cursor_state,
            result_count: count,
            total: answer.and_then(|answer| answer.page.lexical.total),
            zero_results: count.map(|count| count == 0),
            lexical_zero,
            interpretation: match answer {
                Some(answer) if answer.interpretation.is_some() => "applied",
                Some(_) => "not-applied",
                None => "unknown",
            },
            retrieval_mode: answer.map(|answer| answer.retrieval_mode),
            outcome: if answer.is_some() {
                "success"
            } else {
                "failure"
            },
        })
    }
}

/// One search read at once, for a host that measures nothing.
pub async fn read_search<P, T>(
    raw_query: &str,
    port: &P,
    text: &TextPreparer<'_, T>,
    embedding: Option<&impl QueryEmbeddingPort>,
    rescue_enabled: bool,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync,
) -> ObservedSearch<<P as LexicalQueryPort>::Error>
where
    P: RecoveryQueryPort + SemanticQueryPort,
    T: ServedSetCodes<Error = <P as LexicalQueryPort>::Error>,
{
    let search = ItemSearch::from_query(raw_query);
    search
        .read(port, text, embedding, rescue_enabled, collate)
        .await
}

fn observation_dimensions(request: &SearchRequest) -> (String, &'static str) {
    let present = |field: &Option<String>| field.as_ref().is_some_and(|value| !value.is_empty());
    let filters = [
        (present(&request.category), "category"),
        (present(&request.tag), "tag"),
        (present(&request.blueprint_id), "blueprint"),
        (present(&request.language), "language"),
        (true, "status"),
        (request.market_activity.is_some(), "market-activity"),
        (present(&request.price_min), "price-min"),
        (present(&request.price_max), "price-max"),
        (request.in_stock, "in-stock"),
        (!request.field_filters.is_empty(), "field"),
        (!request.reference_filters.is_empty(), "reference"),
        (!request.dimension_filters.is_empty(), "dimension"),
    ];
    let filter_state = filters
        .into_iter()
        .filter_map(|(set, name)| set.then_some(name))
        .collect::<Vec<_>>()
        .join(",");
    let sort = [
        "relevance",
        "title_asc",
        "title_desc",
        "newest",
        "price_asc",
        "price_desc",
    ]
    .into_iter()
    .find(|order| *order == request.sort.as_deref().unwrap_or("relevance"))
    .unwrap_or("other");
    (filter_state, sort)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SearchIdentity {
    query_hash: String,
    result_set_key: String,
}

// Order matters: the incumbent hashes the bytes of JSON.stringify on this
// ordered set of requested filters, not the effective read or its position.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IdentityInput<'a> {
    search: &'a str,
    category: Option<&'a str>,
    tag: Option<&'a str>,
    blueprint_id: Option<&'a str>,
    language: Option<&'a str>,
    status: &'a Status,
    market_activity: Option<&'a MarketActivity>,
    price_min: Option<&'a str>,
    price_max: Option<&'a str>,
    in_stock: bool,
    field_filters: &'a [FieldFilter],
    reference_filters: &'a [ReferenceFilter],
    dimension_filters: &'a [DimensionFilter],
    sort: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    interpreted: Option<bool>,
}

impl SearchIdentity {
    fn of(request: &SearchRequest) -> Self {
        let search = normalize_identity_text(request.search.as_deref().unwrap_or_default());
        let input = IdentityInput {
            search: &search,
            category: request.category.as_deref(),
            tag: request.tag.as_deref(),
            blueprint_id: request.blueprint_id.as_deref(),
            language: request.language.as_deref(),
            status: &request.status,
            market_activity: request.market_activity.as_ref(),
            price_min: request.price_min.as_deref(),
            price_max: request.price_max.as_deref(),
            in_stock: request.in_stock,
            field_filters: &request.field_filters,
            reference_filters: &request.reference_filters,
            dimension_filters: &request.dimension_filters,
            sort: request.sort.as_deref().unwrap_or("relevance"),
            interpreted: request.interpreted.filter(|value| *value),
        };
        // All fields have infallible JSON encodings: strings, booleans,
        // unit enums, and ordered lists of string records.
        let bytes = serde_json::to_vec(&input).expect("serialize Discovery search identity");
        Self {
            query_hash: format!("{:x}", Sha256::digest(search.as_bytes())),
            result_set_key: format!("{:x}", Sha256::digest(bytes)),
        }
    }
}

#[cfg(test)]
mod tests {
    use chase_sets_discovery_search_paging::lexical::LexicalRows;
    use serde_json::{json, to_value};

    use super::*;

    fn identity(query: &str) -> SearchIdentity {
        SearchIdentity::of(&SearchRequest::from_query(query))
    }

    #[test]
    fn established_hashes_match_the_incumbent_for_default_and_ordered_filters() {
        // From the incumbent searchParamsFromRequest, normalizeSimpleSearchText
        // and searchIdentity on Node.
        assert_eq!(
            identity("").result_set_key,
            "8d48d0fcc3e7c48d294b338e7149f3240992e7bae7b83b6f11218ebe3383a1e9"
        );
        let query = concat!(
            "search=M%C3%A9w%21+%CE%9F%CE%A3+%E3%81%8C&category=pokemon-tcg",
            "&tag=featured&blueprintId=main&language=ja&marketActivity=listings",
            "&priceMin=1.50&priceMax=25&inStock=true&field.condition=NM&field.condition=LP",
            "&reference.set=SV04&dimension.form=raw&sort=title_asc",
        );
        let expected = SearchIdentity {
            query_hash: "f75971caa1c88c6197b279f71f93fe3faa861579096dc9617034c54b6a5e5f98".into(),
            result_set_key: "66d59776a067cb2e21134b4b5f965c3b2bb4e11fdb9acb2fa375c645715d4330"
                .into(),
        };
        assert_eq!(identity(query), expected);
        assert_eq!(
            identity(&format!(
                "{query}&limit=2&offset=9&cursor=invalid%3F&includeTotal=true"
            )),
            expected,
        );
        assert_ne!(
            identity(&query.replace(
                "condition=NM&field.condition=LP",
                "condition=LP&field.condition=NM"
            )),
            expected,
        );
    }

    #[test]
    fn interpreted_marker_changes_the_result_set_but_not_the_text_hash() {
        let ordinary = identity("search=Mew");
        let marked = identity("search=Mew&interpreted=false");
        assert_eq!(marked.query_hash, ordinary.query_hash);
        assert_eq!(
            marked.result_set_key,
            "32391258814b4a28b1f1e6ea2db03e383e11d9eee0e8a2b11925252fea2e61b6"
        );
        assert_ne!(marked.result_set_key, ordinary.result_set_key);
    }

    #[test]
    fn wire_omits_internal_cursor_state_and_only_reports_actual_restarts() {
        let render = |cursor_state| {
            let result = SearchResult {
                page: SearchPage {
                    lexical: LexicalRows {
                        items: vec![],
                        category_counts: vec![],
                        total: None,
                        next_cursor: None,
                    },
                    facets: vec![],
                },
                retrieval_mode: RetrievalMode::Lexical,
                lexical_count: None,
                cursor_state,
                interpretation: None,
            };
            to_value(SearchResponse::from_result(result, identity(""))).unwrap()
        };
        let mut expected = json!({
            "items": [], "facets": [], "category_counts": [], "total": null, "count": 0,
            "nextCursor": null, "retrievalMode": "lexical", "lexicalCount": null,
            "queryHash": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "resultSetKey": "8d48d0fcc3e7c48d294b338e7149f3240992e7bae7b83b6f11218ebe3383a1e9",
        });
        assert_eq!(render(CursorState::Fresh), expected);
        assert_eq!(render(CursorState::Cursor), expected);
        expected["cursorRestarted"] = json!(true);
        assert_eq!(render(CursorState::Restarted), expected);
    }
}
