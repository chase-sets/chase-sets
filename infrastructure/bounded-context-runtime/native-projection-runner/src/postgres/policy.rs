//! The platform policy documents a job reads its dials from.
use super::{Error, Handler};
use serde_json::Value;

/// The first of `listActivePolicyDocuments`' candidates whose window covers a
/// time, each bound cut to the whole milliseconds a JavaScript date holds. An
/// infinite bound is no date, so no window with one covers anything.
const ACTIVE: &str = "SELECT value FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
       AND isfinite(effective_from)
       AND date_trunc('milliseconds', effective_from) <= $2::text::timestamptz
       AND (effective_until IS NULL
         OR isfinite(effective_until) AND $2::text::timestamptz < date_trunc('milliseconds', effective_until))
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC
     LIMIT 1";

impl Handler<'_> {
    /// The value `resolvePolicy` decodes for `key` at `at`. None: no document
    /// covers it, and the policy's launch value stands.
    pub async fn active_policy(&self, key: &str, at: &str) -> Result<Option<Value>, Error> {
        let rows = self.rows(ACTIVE, &[&key, &at]).await?;
        let value = rows.first().map(|row| row.try_get(0));
        value.transpose().map_err(|_| Error::State)
    }
}
