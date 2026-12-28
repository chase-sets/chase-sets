use super::vocabulary::{Candidate, resolve_at};
use super::{
    NATIVE_SERVED_SET_CODES, NATIVE_SUGGESTIONS, SuggestionRead, SuggestionRow, Suggestions,
    get_suggestions,
};
pub use chase_sets_managed_postgres::ConnectionError as NativeConnectError;
use chase_sets_managed_postgres::{ManagedClient, connect};
use std::time::{Duration, Instant};

/// A serving process gets the Discovery read, not the underlying SQL client.
pub struct NativeSuggestionReader {
    client: ManagedClient,
    cache: super::VocabularyCache,
}

impl NativeSuggestionReader {
    pub fn new(client: ManagedClient) -> Self {
        Self {
            client,
            cache: super::VocabularyCache::default(),
        }
    }

    /// Use the verified connector and return only the Discovery capability.
    /// The serving process must poll the driver and own connection recovery.
    pub async fn open(
        target: &str,
    ) -> Result<
        (
            Self,
            impl Future<Output = Result<(), NativeConnectError>> + Send + 'static + use<>,
        ),
        NativeConnectError,
    > {
        let (client, driver) = connect(target).await?;
        Ok((Self::new(client), driver))
    }

    /// Check both serving views without reading a row or touching the
    /// vocabulary cache. PostgreSQL still checks the columns and SELECT grants.
    pub async fn ready(&self) -> bool {
        self.client
            .client()
            .query(
                "SELECT i.catalog_item_id, i.title, i.subtitle, i.slug, i.category_names,
                        i.status, i.search_text, i.search_text_simple, i.set_code,
                        i.card_variant,
                        v.value, v.effective_from, v.effective_until, v.updated_at, v.document_id
                 FROM public.discovery_suggestion_items AS i
                 CROSS JOIN public.discovery_suggestion_vocabulary_candidates AS v
                 LIMIT 0",
                &[],
            )
            .await
            .is_ok()
    }

    pub async fn read(
        &self,
        uri: &http::Uri,
        at_ms: i64,
        on_stale: impl FnOnce(Duration),
    ) -> Result<Suggestions, NativeReadError> {
        get_suggestions(&mut Reader(&self.client), uri, || async {
            let (candidates, stale) = self
                .cache
                .candidates(Instant::now, read_vocabulary_candidates(&self.client))
                .await?;
            if let Some(age) = stale {
                on_stale(age);
            }
            resolve_at(&candidates, at_ms).map_err(|_| NativeReadError::Vocabulary)
        })
        .await
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeReadError {
    Vocabulary,
    Query,
    Row,
}

struct Reader<'a>(&'a ManagedClient);

impl SuggestionRead for Reader<'_> {
    type Error = NativeReadError;

    async fn served_set_codes(
        &mut self,
        candidates: &[String],
    ) -> Result<Vec<String>, Self::Error> {
        self.0
            .client()
            .query(NATIVE_SERVED_SET_CODES, &[&candidates])
            .await
            .map_err(|_| NativeReadError::Query)?
            .iter()
            .map(|row| row.try_get("set_code").map_err(|_| NativeReadError::Row))
            .collect()
    }

    async fn suggestions(
        &mut self,
        (status, english, simple, limit): (&str, &str, &str, i64),
    ) -> Result<Vec<SuggestionRow>, Self::Error> {
        self.0
            .client()
            .query(NATIVE_SUGGESTIONS, &[&status, &english, &simple, &limit])
            .await
            .map_err(|_| NativeReadError::Query)?
            .iter()
            .map(|row| {
                Ok(SuggestionRow {
                    catalog_item_id: row
                        .try_get("catalog_item_id")
                        .map_err(|_| NativeReadError::Row)?,
                    title: row.try_get("title").map_err(|_| NativeReadError::Row)?,
                    subtitle: row.try_get("subtitle").map_err(|_| NativeReadError::Row)?,
                    slug: row.try_get("slug").map_err(|_| NativeReadError::Row)?,
                    category: row.try_get("category").map_err(|_| NativeReadError::Row)?,
                    card_variant: row
                        .try_get("card_variant")
                        .map_err(|_| NativeReadError::Row)?,
                })
            })
            .collect()
    }
}

async fn read_vocabulary_candidates(
    client: &ManagedClient,
) -> Result<Vec<Candidate>, NativeReadError> {
    // The TS pool decodes timestamps to millisecond Date instants. Keep the
    // original precision for ordering the rows, not for comparing windows.
    client
        .client()
        .query(
            "SELECT value::text AS value,
                    floor(extract(epoch FROM effective_from) * 1000)::bigint AS from_ms,
                    floor(extract(epoch FROM effective_until) * 1000)::bigint AS until_ms
             FROM public.discovery_suggestion_vocabulary_candidates
             ORDER BY effective_from DESC, updated_at DESC, document_id DESC",
            &[],
        )
        .await
        .map_err(|_| NativeReadError::Query)?
        .iter()
        .map(|row| {
            Ok(Candidate {
                value: row.try_get("value").map_err(|_| NativeReadError::Row)?,
                from_ms: row.try_get("from_ms").map_err(|_| NativeReadError::Row)?,
                until_ms: row.try_get("until_ms").map_err(|_| NativeReadError::Row)?,
            })
        })
        .collect()
}
