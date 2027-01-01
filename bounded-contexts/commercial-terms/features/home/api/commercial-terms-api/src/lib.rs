//! What an operator reads and changes of Commercial Terms, and the fees anyone may read, for the
//! platform API's native host. README.md lists the routes and the database access they need.

mod agreements;
mod body;
mod changes;
mod fee_changes;
mod fees;
pub mod first_policies;
mod home;
#[cfg(test)]
mod incumbent_tests;
mod preview;
mod routes;
mod schedules;
mod terms;

pub use fee_changes::GOVERNED as POLICIES;
pub use routes::CONTEXT;

use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The context, as events, databases and counters name it.
const NAME: &str = "commercial-terms";

type Row = Map<String, Value>;

fn not_found(message: &str) -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", message)
}

/// A `CommercialTermsDomainError`, as the API answers one.
fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// Part of a list, and how long the whole of it is.
struct Listed {
    items: Vec<Row>,
    total: i64,
}

impl Listed {
    /// The statement that counts answers one row, whose `count` is a `bigint` and so is told as text.
    async fn read(
        db: &Pool,
        (count, scope): (&str, &[Bind<'_>]),
        (page, binds): (&str, &[Bind<'_>]),
    ) -> Result<Self, Failed> {
        let counted = rows::all(db, count, scope).await?;
        let total = counted.first().and_then(|row| row.get("count")?.as_str());
        let total = total.and_then(|total| total.parse().ok());
        Ok(Self {
            total: total.ok_or_else(rows::unread)?,
            items: rows::all(db, page, binds).await?,
        })
    }

    fn answer(self) -> Answer {
        let count = self.items.len();
        Answer::ok(json!({ "items": self.items, "total": self.total, "count": count }))
    }
}

/// Every revision of a document, the last one recorded first, and those of one moment by the number of
/// their id, which is told as text. The columns are named as each route tells them.
fn history(document: &str, value: &str) -> String {
    format!(
        "SELECT history_id::text AS history_id, event_id, {document}, event_type, actor_user_id, \
             status, {value}, effective_from, effective_until, recorded_at \
         FROM platform_policy_document_history WHERE document_id = $1 \
         ORDER BY recorded_at DESC, platform_policy_document_history.history_id DESC"
    )
}

/// A document with its revisions, or what is said when there is none. The first of `binds` is its id.
async fn single(
    db: &Pool,
    sql: &str,
    binds: &[Bind<'_>],
    history: &str,
    missing: &str,
) -> Result<Answer, Failed> {
    let found = rows::all(db, sql, binds).await?.into_iter().next();
    let Some(mut document) = found else {
        return Ok(not_found(missing));
    };
    let revisions = rows::all(db, history, &binds[..1]).await?;
    document.insert("history".into(), revisions.into());
    Ok(Answer::ok(document.into()))
}
