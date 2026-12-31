//! Semantic rescue, after structured lookup and lexical recovery did not win.
//! The caller supplies the embedding cache and the bound-read capability.

use std::{collections::HashSet, fmt::Write, future::Future};

use serde_json::Value;

use crate::{Binding, js_whitespace};

use super::{
    LexicalRequest, MarketSummaryRow, Statement, bounded_search_text,
    filters::{Scope, build},
    market_summary_for_transport,
    page::{SearchRow, summaries_by_id},
};

const WIDTH: usize = 1024;
const LEXICAL_THRESHOLD: usize = 3;
const TOP_K: usize = 24;
const MINIMUM_SIMILARITY: f64 = 0.52;

#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Eligibility {
    pub rescue_enabled: bool,
    pub embedding_available: bool,
    pub protected: bool,
    pub interpreted: bool,
}

/// Use the effective request (after cursor decoding), not the raw URL. A
/// rejected cursor can rescue on the restarted first page; a continuation can't.
pub fn candidate_limit(
    request: &LexicalRequest,
    eligibility: &Eligibility,
    lexical_count: usize,
) -> Option<usize> {
    (eligibility.rescue_enabled
        && eligibility.embedding_available
        && !eligibility.protected
        && !eligibility.interpreted
        && request.paging.cursor.is_none()
        && request.paging.search.as_deref().is_some_and(|text| {
            !bounded_search_text(text)
                .trim_matches(js_whitespace)
                .is_empty()
        })
        && matches!(request.paging.sort.as_deref(), None | Some("relevance"))
        && lexical_count < LEXICAL_THRESHOLD)
        .then(|| TOP_K + lexical_count)
}

/// The adapter owns normalization, cache, cancellation and the provider call.
pub trait QueryEmbeddingPort: Sync {
    type Error;

    fn query_embedding(
        &self,
        query: &str,
    ) -> impl Future<Output = Result<Vec<f64>, Self::Error>> + Send;
}

/// Only the vector candidate read and its market summary hydration are needed.
pub trait SemanticQueryPort: Sync {
    type Error;

    fn text_market_price(&self) -> bool {
        false
    }

    fn semantic_candidates(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<SearchRow>, Self::Error>> + Send;

    fn market_summaries(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<MarketSummaryRow>, Self::Error>> + Send;
}

/// Call only for an initial lexical page after lexical recovery misses, using
/// the original query and filters with the effective cursor. An optional read
/// failure or no additions leaves the complete lexical answer unchanged.
pub async fn try_rescue_page(
    port: &impl SemanticQueryPort,
    embedding: &impl QueryEmbeddingPort,
    request: &LexicalRequest,
    eligibility: &Eligibility,
    items: &mut Vec<SearchRow>,
    next_cursor: &mut Option<String>,
) -> bool {
    let Some(limit) = candidate_limit(request, eligibility, items.len()) else {
        return false;
    };
    let query = bounded_search_text(request.paging.search.as_deref().unwrap_or(""))
        .trim_matches(js_whitespace);
    let Ok(vector) = embedding.query_embedding(query).await else {
        return false;
    };
    if !vector.iter().any(|&value| value != 0.0) {
        return false;
    }
    let Ok(statement) = compile(request, &vector, limit) else {
        return false;
    };
    let Ok(candidates) = port.semantic_candidates(&statement).await else {
        return false;
    };
    let Some(statement) = summary_for_transport(request, &candidates, port.text_market_price())
    else {
        return false;
    };
    let Ok(summaries) = port.market_summaries(&statement).await else {
        return false;
    };
    append_rescue(items, next_cursor, Some(candidates), summaries)
}

#[derive(Debug)]
pub struct InvalidEmbedding;

impl std::fmt::Display for InvalidEmbedding {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Discovery semantic query embedding must contain {WIDTH} finite values."
        )
    }
}

impl std::error::Error for InvalidEmbedding {}

pub fn compile(
    request: &LexicalRequest,
    embedding: &[f64],
    candidate_limit: usize,
) -> Result<Statement, InvalidEmbedding> {
    if embedding.len() != WIDTH || embedding.iter().any(|value| !value.is_finite()) {
        return Err(InvalidEmbedding);
    }
    let mut vector = String::from("[");
    let mut number = ryu_js::Buffer::new();
    for (index, &value) in embedding.iter().enumerate() {
        if index > 0 {
            vector.push(',');
        }
        write!(vector, "{}", number.format_finite(value)).expect("writing to String");
    }
    vector.push(']');

    // Unlike category counts, this aliased read keeps the category constraint;
    // unlike lexical ranking, it adds no tsquery predicate or page cursor.
    let filter = build(request, None, None, Scope::AliasedItems);
    let vector_slot = filter.bindings.len() + 1;
    let minimum_slot = vector_slot + 1;
    let limit_slot = vector_slot + 2;
    let distance = format!("item.search_embedding <#> ${vector_slot}::halfvec({WIDTH})");
    let mut conditions = filter.conditions;
    // The vector index knows no filter besides the status and gives 40 candidates. That is
    // more than a search asks for, though fewer than the largest limit, but a filter could
    // leave too few of them, so a filtered search compares every match: the index cannot
    // give the order of the similarity, only that of the distance alone.
    let by_index = conditions.len() == 1;
    conditions.push("item.search_embedding IS NOT NULL".into());
    if !by_index {
        conditions.push(format!("-({distance}) >= ${minimum_slot}"));
    }
    let mut bindings = filter.bindings;
    bindings.extend([
        Binding::Halfvec(vector),
        Binding::Float8(MINIMUM_SIMILARITY),
        Binding::Bigint(candidate_limit.clamp(1, 200) as i64),
    ]);
    let matches = format!(
        "SELECT item.catalog_item_id, item.slug, item.language_code, item.title_i18n, item.title,
                item.subtitle_i18n, item.subtitle, item.description_i18n, item.description,
                item.display_badges,
                item.blueprint_id, item.blueprint_name, item.status, item.category_names,
                item.category_slugs, item.tags, item.image_urls, item.product_asset_sets,
                item.image_fallback, item.updated_at, -({distance}) AS semantic_similarity,
                {}
         FROM {}
         WHERE {}",
        super::card_variant_column("item.catalog_item_id"),
        filter.from,
        conditions.join(" AND "),
    );
    let rows = if by_index {
        format!(
            "SELECT * FROM ({matches}
             ORDER BY {distance} ASC
             LIMIT ${limit_slot}) AS nearest
             WHERE semantic_similarity >= ${minimum_slot}"
        )
    } else {
        matches
    };
    Ok(Statement {
        kind: Some(super::StatementKind::SemanticCandidates),
        sql: format!(
            "{rows}
             ORDER BY semantic_similarity DESC, title ASC, catalog_item_id ASC
             LIMIT ${limit_slot}"
        ),
        bindings,
    })
}

pub fn summary_statement(request: &LexicalRequest, rows: &[SearchRow]) -> Option<Statement> {
    summary_for_transport(request, rows, false)
}

fn summary_for_transport(
    request: &LexicalRequest,
    rows: &[SearchRow],
    text_market_price: bool,
) -> Option<Statement> {
    let ids = rows
        .iter()
        .map(|row| item_id(row).map(str::to_owned))
        .collect::<Option<Vec<_>>>()?;
    market_summary_for_transport(request, ids, text_market_price)
}

/// Keep lexical metadata and order. Return false when the caller should keep
/// the lexical answer unchanged, including when the optional semantic read fails.
pub fn append_rescue(
    items: &mut Vec<SearchRow>,
    next_cursor: &mut Option<String>,
    candidates: Option<Vec<SearchRow>>,
    summaries: Vec<MarketSummaryRow>,
) -> bool {
    let Some(candidates) = candidates else {
        return false;
    };
    let Some(lexical_ids) = items.iter().map(item_id).collect::<Option<HashSet<_>>>() else {
        return false;
    };
    if candidates
        .iter()
        .any(|candidate| item_id(candidate).is_none())
    {
        return false;
    }
    let summaries = summaries_by_id(summaries);
    let additions = candidates
        .into_iter()
        .filter_map(|mut candidate| {
            let id = item_id(&candidate)?;
            if lexical_ids.contains(id) {
                return None;
            }
            let summary = summaries.get(id).map_or(Value::Null, |summary| {
                serde_json::to_value(summary).expect("market summary is serializable")
            });
            candidate.insert("market_summary".into(), summary);
            Some(candidate)
        })
        .take(TOP_K)
        .collect::<Vec<_>>();
    if additions.is_empty() {
        return false;
    }
    items.extend(additions);
    *next_cursor = None;
    true
}

fn item_id(row: &SearchRow) -> Option<&str> {
    row.get("catalog_item_id")?.as_str()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vector_distance_threshold_and_limit_use_distinct_parameter_kinds() {
        let request: LexicalRequest = serde_json::from_str("{}").unwrap();
        let statement = compile(&request, &[0.25; WIDTH], 24).unwrap();
        let bindings = &statement.bindings;
        let [
            Binding::Halfvec(vector),
            Binding::Float8(minimum),
            Binding::Bigint(24),
        ] = &bindings[bindings.len() - 3..]
        else {
            panic!("expected halfvec, float8, and bigint bindings");
        };
        assert_eq!(*minimum, MINIMUM_SIMILARITY);
        assert_eq!(
            serde_json::from_str::<Vec<f64>>(vector).unwrap(),
            vec![0.25; WIDTH]
        );
        let wire = serde_json::to_value(bindings).unwrap();
        assert_eq!(
            wire.as_array().unwrap()[bindings.len() - 3..],
            [
                serde_json::json!(vector),
                serde_json::json!(0.52),
                serde_json::json!(24)
            ]
        );
    }
}
