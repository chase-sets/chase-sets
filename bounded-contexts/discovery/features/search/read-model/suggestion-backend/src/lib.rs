#[cfg(feature = "native-postgres")]
mod postgres;
mod query;
#[cfg(feature = "native-postgres")]
pub use postgres::{NativeReadError, native_suggestions};

use std::collections::HashSet;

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
    ($relation:literal) => {
        concat!("
    SELECT catalog_item_id, title, subtitle, slug,
           CASE WHEN jsonb_array_length(category_names) > 0 THEN category_names ->> 0 ELSE NULL END AS category
    FROM ", $relation, "
    WHERE status = $1
      AND (search_text @@ to_tsquery('english', $2) OR search_text_simple @@ to_tsquery('simple', $3))
    ORDER BY (ts_rank(search_text, to_tsquery('english', $2)) + ts_rank(search_text_simple, to_tsquery('simple', $3))) DESC,
             title ASC, catalog_item_id ASC
    LIMIT $4")
    };
}

pub const SERVED_SET_CODES: &str = served_set_codes_sql!("discovery_search_items");
pub const SUGGESTIONS: &str = suggestions_sql!("discovery_search_items");
#[cfg(feature = "native-postgres")]
const NATIVE_SERVED_SET_CODES: &str = served_set_codes_sql!("public.discovery_suggestion_items");
#[cfg(feature = "native-postgres")]
const NATIVE_SUGGESTIONS: &str = suggestions_sql!("public.discovery_suggestion_items");

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub catalog_item_id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub slug: String,
    pub category: Option<String>,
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

/// The existing GET route accepts the first `q` and `limit` query values.
/// The host still owns routing, policy resolution, and error translation.
pub async fn get_suggestions<R: SuggestionRead>(
    read: &mut R,
    uri: &http::Uri,
    vocabulary: &Vocabulary,
) -> Result<Suggestions, R::Error> {
    let mut query = None;
    let mut limit = None;
    for (key, value) in form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes()) {
        match key.as_ref() {
            "q" if query.is_none() => query = Some(value),
            "limit" if limit.is_none() => limit = Some(value),
            _ => {}
        }
    }
    suggest(
        read,
        query.as_deref().unwrap_or_default(),
        limit.as_deref(),
        vocabulary,
    )
    .await
}

async fn suggest<R: SuggestionRead>(
    read: &mut R,
    query: &str,
    limit: Option<&str>,
    vocabulary: &Vocabulary,
) -> Result<Suggestions, R::Error> {
    let query = SuggestionQuery::parse(query, limit);
    let candidates = query.set_code_candidates();
    let mut served_codes = HashSet::new();
    if !candidates.is_empty() {
        served_codes.extend(read.served_set_codes(&candidates).await?);
    }
    let Some(QueryPlan {
        english,
        simple,
        limit,
    }) = query.plan(&served_codes, vocabulary)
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
    async fn blank_needs_no_projection_but_a_read_failure_is_not_empty_success() {
        let vocabulary = Vocabulary::new();
        let blank = "/suggest?q=".parse().unwrap();
        let nonblank = "/suggest?q=ember".parse().unwrap();
        assert_eq!(
            get_suggestions(&mut Unavailable, &blank, &vocabulary)
                .await
                .unwrap()
                .count,
            0
        );
        assert_eq!(
            get_suggestions(&mut Unavailable, &nonblank, &vocabulary).await,
            Err("projection unavailable")
        );
    }
}
