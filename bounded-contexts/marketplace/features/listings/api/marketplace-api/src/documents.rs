//! The policy documents the context stores: `queries.ts` and `resolver.ts` of the platform policy.

use crate::{Row, counted, text};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::body::Words;
use serde_json::Value;

/// The first active document whose window covers a time, each window in whole milliseconds.
const IN_FORCE: &str = "SELECT document_id, value, effective_from, effective_until \
    FROM platform_policy_documents \
    WHERE policy_key = $1 AND status = 'active' \
    AND date_trunc('milliseconds', effective_from) <= $2::text::timestamptz \
    AND (effective_until IS NULL OR date_trunc('milliseconds', effective_until) > $2::text::timestamptz) \
    ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

const DOCUMENT: &str = "SELECT document_id, policy_key, context_name, schema_summary, status, value, \
    effective_from, effective_until, created_at, updated_at FROM platform_policy_documents \
    WHERE document_id = $1";

/// What became of a document, the latest first. Of two of one time the order is by their numbers, which are
/// told as text.
const HISTORY: &str = "SELECT history_id::text AS history_id, event_id, document_id, policy_key, \
    event_type, actor_user_id, status, value, effective_from, effective_until, recorded_at \
    FROM platform_policy_document_history WHERE document_id = $1 \
    ORDER BY recorded_at DESC, platform_policy_document_history.history_id DESC";

const WRITTEN: &str =
    "SELECT COUNT(*) AS count FROM platform_policy_document_history WHERE document_id = $1";

/// What is said of a time a document cannot hold in: `decidePolicyDocument`.
pub const WINDOW: Words = Words {
    from: "Policy effective-from must be an ISO timestamp.",
    until: "Policy effective-until must be an ISO timestamp.",
    order: "Policy effective-until must be after effective-from.",
};

pub struct InForce {
    pub id: String,
    pub value: Value,
    pub from: Value,
    pub until: Value,
}

/// What a policy says at `now`. None where no document does, and what is compiled in counts.
pub async fn in_force(db: &Pool, key: &str, now: &str) -> Result<Option<InForce>, Failed> {
    let found = rows::all(db, IN_FORCE, &[Bind::Text(key), Bind::Text(now)]).await?;
    let read = |mut row: Row| {
        Ok(InForce {
            id: text(&row, "document_id")?.to_owned(),
            value: row.remove("value").ok_or_else(rows::unread)?,
            from: row.remove("effective_from").ok_or_else(rows::unread)?,
            until: row.remove("effective_until").ok_or_else(rows::unread)?,
        })
    };
    found.into_iter().next().map(read).transpose()
}

/// `getPolicyDocument`: a document, whatever policy it is of, with all that became of it.
pub async fn single(db: &Pool, id: &str) -> Result<Option<Row>, Failed> {
    let of = [Bind::Text(id)];
    let Some(mut document) = rows::all(db, DOCUMENT, &of).await?.into_iter().next() else {
        return Ok(None);
    };
    let history = rows::all(db, HISTORY, &of).await?;
    document.insert("history".into(), history.into());
    Ok(Some(document))
}

/// How many times a document was written.
pub async fn versions(db: &Pool, id: &str) -> Result<i64, Failed> {
    let written = rows::all(db, WRITTEN, &[Bind::Text(id)]).await?;
    counted(written.first(), "count")
}

/// What is logged of a policy no command stores.
pub fn unread() -> Failed {
    Failed("a policy could not be read".into())
}
