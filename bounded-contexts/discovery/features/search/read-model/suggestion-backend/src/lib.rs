#[cfg(feature = "native-postgres")]
mod postgres;
mod query;
mod request_query;
mod vocabulary;
#[cfg(feature = "native-postgres")]
mod vocabulary_cache;
#[cfg(feature = "native-postgres")]
pub use postgres::{NativeConnectError, NativeReadError, NativeSuggestionReader};
pub use vocabulary::{InvalidVocabulary, decode_stored_vocabulary};
#[cfg(feature = "native-postgres")]
pub use vocabulary_cache::VocabularyCache;

use std::{borrow::Borrow, collections::HashSet};

pub use query::Vocabulary;
use query::{QueryPlan, SuggestionQuery};
use serde::{Deserialize, Serialize};

// Keep the compatibility fixture's SQL bytes, parameter order and ranking
// unchanged. Only the native login uses the narrower projection.
macro_rules! served_set_codes_sql {
    ($relation:literal) => {
        concat!(
            "
    SELECT candidate.set_code FROM unnest($1::text[]) AS candidate(set_code)
    WHERE EXISTS (SELECT 1 FROM ",
            $relation,
            " AS item WHERE item.set_code = candidate.set_code)"
        )
    };
}

macro_rules! suggestions_sql {
    ($relation:literal, $printing:literal) => {
        concat!("
    SELECT catalog_item_id, title, subtitle, slug,
           CASE WHEN jsonb_array_length(category_names) > 0 THEN category_names ->> 0 ELSE NULL END AS category,
           (SELECT ", $printing, " FROM ", $relation, " AS printed WHERE printed.catalog_item_id = ", $relation, ".catalog_item_id) AS card_variant
    FROM ", $relation, "
    WHERE status = $1
      AND (search_text @@ to_tsquery('english', $2) OR search_text_simple @@ to_tsquery('simple', $3))
    ORDER BY (ts_rank(search_text, to_tsquery('english', $2)) + ts_rank(search_text_simple, to_tsquery('simple', $3))) DESC,
             title ASC, catalog_item_id ASC
    LIMIT $4")
    };
}

pub const SERVED_SET_CODES: &str = served_set_codes_sql!("discovery_search_items");
pub const SUGGESTIONS: &str = suggestions_sql!(
    "discovery_search_items",
    r#"CASE WHEN printed.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(printed.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END"#
);
// A semi-join can scan and deduplicate the entire restricted UNION view.
// The lateral limit keeps this an indexable existence probe per candidate.
#[cfg(feature = "native-postgres")]
const NATIVE_SERVED_SET_CODES: &str = "
    SELECT candidate.set_code FROM unnest($1::text[]) AS candidate(set_code)
    JOIN LATERAL (
        SELECT 1 FROM public.discovery_suggestion_items AS item
        WHERE item.set_code = candidate.set_code LIMIT 1
    ) AS present ON true";
#[cfg(feature = "native-postgres")]
const NATIVE_SUGGESTIONS: &str =
    suggestions_sql!("public.discovery_suggestion_items", "printed.card_variant");

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub catalog_item_id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub slug: String,
    pub category: Option<String>,
    pub card_variant: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Suggestions {
    pub items: Vec<Suggestion>,
    pub count: usize,
}

#[derive(Deserialize)]
pub struct SuggestionRow {
    pub catalog_item_id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub slug: String,
    pub category: Option<String>,
    pub card_variant: Option<String>,
}

/// The adapter owns statement selection; callers supply only the bindings.
///
/// ```compile_fail
/// use chase_sets_discovery_suggestions::SuggestionRead;
/// fn arbitrary<R: SuggestionRead>(reader: &mut R, sql: &'static str) {
///     let _ = reader.served_set_codes(sql, &[]);
/// }
/// ```
pub trait SuggestionRead {
    type Error;

    fn served_set_codes(
        &mut self,
        candidates: &[String],
    ) -> impl Future<Output = Result<Vec<String>, Self::Error>> + Send;

    fn suggestions(
        &mut self,
        bindings: (&str, &str, &str, i64),
    ) -> impl Future<Output = Result<Vec<SuggestionRow>, Self::Error>> + Send;
}

/// `get_suggestions_of` for the query of a URI.
pub async fn get_suggestions<R, V, F>(
    read: &mut R,
    uri: &http::Uri,
    resolve_vocabulary: impl FnOnce() -> F,
) -> Result<Suggestions, R::Error>
where
    R: SuggestionRead,
    V: Borrow<Vocabulary>,
    F: Future<Output = Result<V, R::Error>>,
{
    get_suggestions_of(read, uri.query().unwrap_or_default(), resolve_vocabulary).await
}

/// A parameter as the routes beside this one read it too.
pub fn query_parameter(raw_query: &str, name: &str) -> Option<String> {
    request_query::parameter(raw_query, name).map(Into::into)
}

/// The existing GET route prefers literal `q` and `limit` names over aliases.
/// The host supplies the active policy. Blank bounded queries don't read it;
/// nonblank queries read it once, before either projection operation.
pub async fn get_suggestions_of<R, V, F>(
    read: &mut R,
    raw_query: &str,
    resolve_vocabulary: impl FnOnce() -> F,
) -> Result<Suggestions, R::Error>
where
    R: SuggestionRead,
    V: Borrow<Vocabulary>,
    F: Future<Output = Result<V, R::Error>>,
{
    let query = request_query::parameter(raw_query, "q");
    let limit = request_query::parameter(raw_query, "limit");
    let query = SuggestionQuery::parse(query.as_deref().unwrap_or_default(), limit.as_deref());
    if query.blank {
        return Ok(Suggestions {
            items: Vec::new(),
            count: 0,
        });
    }
    let vocabulary = resolve_vocabulary().await?;
    let candidates = query.set_code_candidates();
    let mut served_codes = HashSet::new();
    if !candidates.is_empty() {
        served_codes.extend(read.served_set_codes(&candidates).await?);
    }
    let Some(QueryPlan {
        english,
        simple,
        limit,
    }) = query.plan(&served_codes, vocabulary.borrow())
    else {
        return Ok(Suggestions {
            items: Vec::new(),
            count: 0,
        });
    };

    let items: Vec<_> = read
        .suggestions(("active", &english, &simple, limit))
        .await?
        .into_iter()
        .map(|row| Suggestion {
            catalog_item_id: row.catalog_item_id,
            title: row.title,
            subtitle: row.subtitle,
            slug: row.slug,
            category: row.category,
            card_variant: row.card_variant,
        })
        .collect();
    Ok(Suggestions {
        count: items.len(),
        items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Unavailable;

    impl SuggestionRead for Unavailable {
        type Error = &'static str;

        async fn served_set_codes(&mut self, _: &[String]) -> Result<Vec<String>, Self::Error> {
            Err("projection unavailable")
        }

        async fn suggestions(
            &mut self,
            _: (&str, &str, &str, i64),
        ) -> Result<Vec<SuggestionRow>, Self::Error> {
            Err("projection unavailable")
        }
    }

    #[tokio::test]
    async fn blank_bounded_query_needs_neither_policy_nor_projection() {
        for url in [
            "/suggest".to_owned(),
            "/suggest?q=%EF%BB%BF&q=ember".to_owned(),
            format!("/suggest?q={}ember", "+".repeat(80)),
        ] {
            let answer = get_suggestions(
                &mut Unavailable,
                &url.parse().unwrap(),
                || -> std::future::Ready<Result<Vocabulary, &'static str>> {
                    panic!("blank query invoked the policy resolver");
                },
            )
            .await
            .unwrap();
            assert!(answer.items.is_empty());
            assert_eq!(answer.count, 0);
        }
    }

    #[tokio::test]
    async fn every_nonblank_query_propagates_a_policy_failure_before_a_projection_failure() {
        for url in ["/suggest?q=ember", "/suggest?q=%21", "/suggest?q=OP+123"] {
            assert_eq!(
                get_suggestions(&mut Unavailable, &url.parse().unwrap(), || async {
                    Err::<Vocabulary, _>("policy unavailable")
                })
                .await,
                Err("policy unavailable")
            );
        }
    }

    #[tokio::test]
    async fn a_projection_failure_after_policy_resolution_is_not_empty_success() {
        assert_eq!(
            get_suggestions(
                &mut Unavailable,
                &"/suggest?q=ember".parse().unwrap(),
                || async { Ok(Vocabulary::new()) }
            )
            .await,
            Err("projection unavailable")
        );
    }
}
