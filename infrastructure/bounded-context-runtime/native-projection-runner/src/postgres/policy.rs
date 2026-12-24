//! The platform policy documents a job reads its dials from.
use super::{Error, Handler};
use serde_json::Value;

/// The first of `listActivePolicyDocuments`' candidates whose window covers a
/// time, each bound cut to the whole milliseconds a JavaScript date holds. An
/// infinite bound is no date, so no window with one covers anything.
const ACTIVE: &str = "SELECT value, document_id,
       to_char(effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
     FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND isfinite(effective_from)
       AND date_trunc('milliseconds', effective_from) <= $2::text::timestamptz
       AND (effective_until IS NULL
         OR isfinite(effective_until) AND $2::text::timestamptz < date_trunc('milliseconds', effective_until))
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 1";

/// The document a policy's value comes from.
#[derive(Debug, Clone, PartialEq)]
pub struct Document {
    pub id: String,
    /// As `toISOString` renders it.
    pub effective_from: String,
    pub value: Value,
}

impl Handler<'_> {
    /// The value `resolvePolicy` decodes for `key` at `at`. None: no document
    /// covers it, and the policy's launch value stands.
    pub async fn active_policy(&self, key: &str, at: &str) -> Result<Option<Value>, Error> {
        let document = self.active_document(key, at).await?;
        Ok(document.map(|document| document.value))
    }

    /// `active_policy` with the document's id and the start of its window.
    pub async fn active_document(&self, key: &str, at: &str) -> Result<Option<Document>, Error> {
        let rows = self.rows(ACTIVE, &[&key, &at]).await?;
        let document = rows.first().map(|row| {
            Ok(Document {
                value: row.try_get(0)?,
                id: row.try_get(1)?,
                effective_from: row.try_get(2)?,
            })
        });
        let document: Option<Result<_, tokio_postgres::Error>> = document;
        document.transpose().map_err(|_| Error::State)
    }
}
