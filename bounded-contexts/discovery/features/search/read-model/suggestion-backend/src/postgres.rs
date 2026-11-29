use super::{
    NATIVE_SERVED_SET_CODES, NATIVE_SUGGESTIONS, SuggestionRead, SuggestionRow, Suggestions,
    Vocabulary, get_suggestions,
};
use chase_sets_managed_postgres::ManagedClient;

#[derive(Debug, PartialEq, Eq)]
pub enum NativeReadError {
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
                })
            })
            .collect()
    }
}

pub async fn native_suggestions(
    client: &ManagedClient,
    uri: &http::Uri,
    vocabulary: &Vocabulary,
) -> Result<Suggestions, NativeReadError> {
    get_suggestions(&mut Reader(client), uri, vocabulary).await
}
