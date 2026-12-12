//! The Discovery search read boundary. Required reads fail the request;
//! optional semantic reads can only improve an otherwise complete page.

use std::cmp::Ordering;

use serde::Serialize;

use crate::CursorState;

use super::{
    InitialRetrievalMode, LexicalQueryPort, LexicalReadError, LexicalReadOptions, LexicalRequest,
    PlanError, SearchPage, bounded_search_text,
    correction::protected_query,
    read_initial_page,
    recovery::{
        AppliedInterpretation, RecoveredMode, RecoveryInput, RecoveryQueryPort, try_recover_page,
    },
    semantic::{Eligibility, QueryEmbeddingPort, SemanticQueryPort, try_rescue_page},
    text::{ServedSetCodes, TextPreparer},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RetrievalMode {
    Lexical,
    Structured,
    Corrected,
    Rescue,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    #[serde(flatten)]
    pub page: SearchPage,
    pub retrieval_mode: RetrievalMode,
    pub lexical_count: Option<f64>,
    pub cursor_state: CursorState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interpretation: Option<AppliedInterpretation>,
}

pub struct SearchOptions {
    pub interpreted: bool,
    pub rescue_enabled: bool,
}

/// Prepare the query in Rust before retrieval, including for a structured hit.
/// The same vocabulary classifies any later interpretation remainder.
pub async fn retrieve_search<P, T>(
    port: &P,
    text: &TextPreparer<'_, T>,
    embedding: Option<&impl QueryEmbeddingPort>,
    request: &LexicalRequest,
    options: SearchOptions,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync,
    on_lexical_observation: impl FnOnce(bool) + Send,
) -> Result<SearchResult, LexicalReadError<<P as LexicalQueryPort>::Error>>
where
    P: RecoveryQueryPort + SemanticQueryPort,
    T: ServedSetCodes<Error = <P as LexicalQueryPort>::Error>,
{
    let prepared = text
        .prepare(request.paging.search.as_deref().unwrap_or(""))
        .await
        .map_err(LexicalReadError::Port)?;
    let mut request = request.clone();
    if let Some(query) = &mut request.paging.search {
        query.truncate(bounded_search_text(query).len());
    }
    let cursor_state = request
        .paging
        .cursor_state()
        .map_err(|error| LexicalReadError::Plan(PlanError::InvalidCursor(error)))?;
    // Recovery keys off the raw position; a restarted cursor is not fresh,
    // and even a negative offset prevents recovery before SQL clamps it.
    let fresh = cursor_state == CursorState::Fresh
        && !request
            .paging
            .offset
            .is_some_and(|n| n != 0.0 && !n.is_nan());
    if cursor_state != CursorState::Cursor {
        request.paging.cursor = None;
    }
    if cursor_state == CursorState::Restarted {
        request.paging.offset = None;
        request.paging.include_total = true;
    }
    let protected = protected_query(&prepared.tokens);
    let mut initial = read_initial_page(
        port,
        &request,
        Some(&prepared.terms),
        LexicalReadOptions {
            protected_query: (!protected.is_empty()).then_some(protected.as_str()),
            ..LexicalReadOptions::default()
        },
        &collate,
        on_lexical_observation,
    )
    .await?;
    let mut mode = RetrievalMode::Structured;
    if initial.retrieval_mode == InitialRetrievalMode::Lexical {
        if let Some(recovered) = try_recover_page(
            port,
            text,
            RecoveryInput {
                request: &request,
                fresh,
                interpreted: options.interpreted,
                words: &prepared.words,
                tokens: &prepared.tokens,
                expansions: text.expansions,
            },
            &initial,
            &collate,
        )
        .await?
        {
            return Ok(SearchResult {
                page: recovered.page,
                retrieval_mode: match recovered.retrieval_mode {
                    RecoveredMode::Lexical => RetrievalMode::Lexical,
                    RecoveredMode::Corrected => RetrievalMode::Corrected,
                },
                lexical_count: recovered.lexical_count,
                cursor_state,
                interpretation: recovered.interpretation,
            });
        }
        mode = RetrievalMode::Lexical;
        if let Some(embedding) = embedding {
            let rows = &mut initial.page.lexical;
            if try_rescue_page(
                port,
                embedding,
                &request,
                &Eligibility {
                    rescue_enabled: options.rescue_enabled,
                    embedding_available: true,
                    protected: !protected.is_empty(),
                    interpreted: options.interpreted,
                },
                &mut rows.items,
                &mut rows.next_cursor,
            )
            .await
            {
                mode = RetrievalMode::Rescue;
            }
        }
    }
    Ok(SearchResult {
        page: initial.page,
        retrieval_mode: mode,
        lexical_count: initial.lexical_count,
        cursor_state,
        interpretation: None,
    })
}
