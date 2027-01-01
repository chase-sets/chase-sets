//! The databases a group opens beyond its source, target and control plane:
//! the one holding the request terminals its writes settle
//! (`Terminals::Context`), and those its handler reads
//! (`Projection::READS`). The host names them once, before its first pass, and
//! each session opens only when a handler needs it.
use super::{Endpoint, Error, Handler, Session, sources_read_only};
use std::{sync::OnceLock, time::Duration};
use tokio_postgres::{Row, types::ToSql};

/// An endpoint kept for the life of the process.
struct Kept {
    context: String,
    url: String,
    database: String,
    role: String,
    schema: String,
    comment: Option<String>,
}

static KEPT: OnceLock<Vec<Kept>> = OnceLock::new();

/// Set once by the host before its first pass, each context once. Returns
/// false if it was already set or a context repeats.
pub fn keep<'a>(endpoints: impl IntoIterator<Item = (&'a str, Endpoint<'a>)>) -> bool {
    let kept: Vec<Kept> = endpoints
        .into_iter()
        .map(|(context, endpoint)| Kept {
            context: context.to_owned(),
            url: endpoint.url.to_owned(),
            database: endpoint.database.to_owned(),
            role: endpoint.role.to_owned(),
            schema: endpoint.schema.to_owned(),
            comment: endpoint.database_comment.map(str::to_owned),
        })
        .collect();
    let repeated = kept
        .iter()
        .enumerate()
        .any(|(i, a)| kept[..i].iter().any(|b| a.context == b.context));
    !repeated && KEPT.set(kept).is_ok()
}

/// A session on `context`, which the host must have named. In a census it refuses
/// writes, as a source's does.
pub(super) async fn open(context: &str) -> Result<Session, Error> {
    let kept = KEPT
        .get()
        .and_then(|kept| kept.iter().find(|kept| kept.context == context))
        .ok_or(Error::Session)?;
    let session = Session::open(Endpoint {
        url: &kept.url,
        database: &kept.database,
        role: &kept.role,
        schema: &kept.schema,
        database_comment: kept.comment.as_deref(),
    })
    .await?;
    if sources_read_only() {
        session.read_only().await?;
    }
    Ok(session)
}

/// The longest one context's reads may take, connecting included.
const LIMIT: Duration = Duration::from_secs(4);

/// The target transaction waits idle while a handler reads elsewhere. One
/// statement on it restarts that wait, so each context's reads are measured
/// against the idle limit alone rather than together, also those that failed: a
/// handler may go on without what they would have said.
const ALIVE: &str = "SELECT 1";

/// A read-only session on another context, for one handler's reads.
pub struct Reader(Session);

impl Reader {
    /// Every failure is `Error::Source`: the group retries the fact.
    pub async fn rows(&self, sql: &str, params: &[&(dyn ToSql + Sync)]) -> Result<Vec<Row>, Error> {
        let client = self.0.db.client();
        client.query(sql, params).await.map_err(|_| Error::Source)
    }
}

impl Handler<'_> {
    /// What `read` returns over a read-only session on `context`, one the
    /// projection's `READS` names. The incumbent's handler reads another
    /// context's tables through that context's own pool, outside its
    /// transaction. Any failure is transient, so the group retries the fact
    /// rather than quarantining its stream.
    pub async fn read_context<T>(
        &self,
        context: &str,
        read: impl AsyncFnOnce(&Reader) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.guard()?;
        let work = async {
            let session = open(context).await?;
            session.read_only().await?;
            read(&Reader(session)).await
        };
        let read = tokio::time::timeout(self.wait(LIMIT), work).await;
        self.still_alive().await?;
        read.map_err(|_| Error::Source)?.map_err(|_| Error::Source)
    }

    /// Restarts the target transaction's idle wait after a read elsewhere.
    pub(super) async fn still_alive(&self) -> Result<(), Error> {
        self.rows(ALIVE, &[]).await.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn endpoint(database: &str) -> Endpoint<'_> {
        Endpoint {
            url: "postgres://localhost/none",
            database,
            role: "reader",
            schema: "public",
            database_comment: None,
        }
    }

    #[tokio::test]
    async fn the_contexts_are_named_once_and_apart() {
        assert_eq!(open("ordering").await.err(), Some(Error::Session));
        let twice = [("ordering", endpoint("a")), ("ordering", endpoint("b"))];
        assert!(!keep(twice));
        assert!(keep([
            ("ordering", endpoint("a")),
            ("catalog", endpoint("b"))
        ]));
        assert!(!keep([("inventory", endpoint("c"))]));
        assert_eq!(open("inventory").await.err(), Some(Error::Session));
    }
}
