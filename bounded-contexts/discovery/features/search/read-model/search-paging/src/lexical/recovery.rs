//! Recovery after the initial lexical read. Keep inferred filters local to
//! the interpreted attempt and share one correction budget across attempts.

use std::{cmp::Ordering, collections::BTreeMap, future::Future};

use serde::Serialize;

use crate::js_whitespace;

use super::{
    InitialRetrieval, InitialRetrievalMode, LexicalReadError, LexicalReadOptions, LexicalRequest,
    SearchPage, SearchTerms, Statement,
    correction::{
        Budget, CorrectionQueryPort, PreparedToken, protected_query, read_corrected_page,
    },
    interpretation::{
        AppliedFilter, CatalogOptionRow, Interpretation, PreparedWord, Vocabulary,
        catalog_options_statement, interpret,
    },
    read_lexical_page,
};

pub trait RecoveryQueryPort: CorrectionQueryPort {
    fn interpretation_options(
        &self,
        statement: &Statement,
    ) -> impl Future<Output = Result<Vec<CatalogOptionRow>, Self::Error>> + Send;
}

pub struct PreparedRemainder {
    pub terms: SearchTerms,
    pub tokens: Vec<PreparedToken>,
}

/// Reclassify the remainder with the same vocabulary and served-set protection
/// as the original text. The service owns that preparation and its dependencies.
pub trait RecoveryText<E>: Sync {
    fn prepare_remainder(
        &self,
        query: &str,
    ) -> impl Future<Output = Result<PreparedRemainder, E>> + Send;

    fn correction_expression(&self, value: &str, simple: bool) -> String;
}

pub struct RecoveryInput<'a> {
    pub request: &'a LexicalRequest,
    /// From the raw request, before cursor restart or offset clamping.
    pub fresh: bool,
    pub interpreted: bool,
    pub words: &'a [PreparedWord],
    pub tokens: &'a [PreparedToken],
    pub expansions: &'a BTreeMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RecoveredMode {
    Lexical,
    Corrected,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedInterpretation {
    pub remaining_query: String,
    pub applied: Vec<AppliedFilter>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveredPage {
    #[serde(flatten)]
    pub page: SearchPage,
    pub retrieval_mode: RecoveredMode,
    pub lexical_count: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interpretation: Option<AppliedInterpretation>,
}

/// Return only a successful recovery, before the caller considers semantic
/// rescue on the original text. Ineligible, all-consumed and empty attempts do
/// not replace the incumbent result. Required read errors are not optional.
pub async fn try_recover_page<P: RecoveryQueryPort>(
    port: &P,
    text: &impl RecoveryText<P::Error>,
    input: RecoveryInput<'_>,
    initial: &InitialRetrieval,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync,
) -> Result<Option<RecoveredPage>, LexicalReadError<P::Error>> {
    let request = input.request;
    if initial.retrieval_mode != InitialRetrievalMode::Lexical
        || !initial.page.lexical.items.is_empty()
        || !input.fresh
        || !request
            .paging
            .search
            .as_deref()
            .is_some_and(|query| !query.trim_matches(js_whitespace).is_empty())
        || !matches!(request.paging.sort.as_deref(), None | Some("relevance"))
    {
        return Ok(None);
    }

    let mut budget = Budget::default();
    if !input.interpreted && input.words.len() > 1 {
        let statement = catalog_options_statement();
        let rows = port
            .interpretation_options(&statement)
            .await
            .map_err(LexicalReadError::Port)?;
        let vocabulary = Vocabulary::from_catalog_rows(rows);
        if let Some(Interpretation {
            remaining_query,
            applied,
            language,
            dimension_filters,
        }) = interpret(
            input.words,
            &vocabulary,
            request.language.as_deref(),
            &request.paging.dimension_filters,
        )
        .filter(|interpretation| !interpretation.remaining_query.is_empty())
        {
            let prepared = text
                .prepare_remainder(&remaining_query)
                .await
                .map_err(LexicalReadError::Port)?;
            let mut interpreted = request.clone();
            interpreted.paging.search = Some(remaining_query.clone());
            if interpreted.language.is_none() {
                interpreted.language = language.map(str::to_owned);
            }
            interpreted
                .paging
                .dimension_filters
                .extend(dimension_filters);

            let protected = protected_query(&prepared.tokens);
            let mut lexical = read_lexical_page(
                port,
                &interpreted,
                Some(&prepared.terms),
                LexicalReadOptions {
                    protected_query: (!protected.is_empty()).then_some(protected.as_str()),
                    ..LexicalReadOptions::default()
                },
                &collate,
            )
            .await?;
            let receipt = AppliedInterpretation {
                remaining_query,
                applied,
            };
            if !lexical.lexical.items.is_empty() {
                lexical.lexical.next_cursor = None;
                return Ok(Some(RecoveredPage {
                    lexical_count: lexical.lexical.total,
                    page: lexical,
                    retrieval_mode: RecoveredMode::Lexical,
                    interpretation: Some(receipt),
                }));
            }
            if let Some(page) = read_corrected_page(
                port,
                &interpreted,
                &prepared.tokens,
                input.expansions,
                &mut budget,
                |value, simple| text.correction_expression(value, simple),
            )
            .await?
            .filter(|page| !page.lexical.items.is_empty())
            {
                return Ok(Some(corrected(page, Some(receipt))));
            }
        }
    }
    Ok(read_corrected_page(
        port,
        request,
        input.tokens,
        input.expansions,
        &mut budget,
        |value, simple| text.correction_expression(value, simple),
    )
    .await?
    .filter(|page| !page.lexical.items.is_empty())
    .map(|page| corrected(page, None)))
}

fn corrected(page: SearchPage, interpretation: Option<AppliedInterpretation>) -> RecoveredPage {
    RecoveredPage {
        page,
        retrieval_mode: RecoveredMode::Corrected,
        lexical_count: Some(0.0),
        interpretation,
    }
}
