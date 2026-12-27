//! What a worker needs to see that nothing happened to a context's groups since
//! their last passes: the event head, and each group's stored revision,
//! generation, checkpoints and blocked streams, in one read. It decides nothing.
//! It holds no lease or transaction and sets nothing on its session, so it may go
//! through a transaction pooler, unlike a pass.
use super::Endpoint;
use chase_sets_managed_postgres::{ManagedClient, connect};
use std::cell::Cell;
use std::time::{Duration, Instant};
use tokio::task::JoinHandle;
use tokio_postgres::types::{ToSql, Type};

/// What one read may take, with the connection it may have to open.
const READ_LIMIT: Duration = Duration::from_millis(800);
/// How long a context goes unread after a failed read, so that one that does not
/// answer does not hold up the others every time.
const PAUSE: Duration = Duration::from_secs(5);

/// The groups of one context, by projection name, and their checkpoints.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Watched {
    pub projections: Vec<&'static str>,
    pub checkpoints: Vec<&'static str>,
}

struct Connection {
    db: ManagedClient,
    driver: JoinHandle<()>,
}
impl Drop for Connection {
    fn drop(&mut self) {
        self.driver.abort();
    }
}

/// Reads one context, over a connection it keeps between reads.
pub struct Reader<'a> {
    context: &'static str,
    endpoint: Endpoint<'a>,
    watched: Watched,
    statement: String,
    connection: Cell<Option<Connection>>,
    paused_until: Cell<Option<Instant>>,
}

impl<'a> Reader<'a> {
    /// None when the endpoint's schema cannot be written into the statement.
    pub fn new(context: &'static str, endpoint: Endpoint<'a>, watched: Watched) -> Option<Self> {
        Some(Self {
            context,
            statement: statement(endpoint.schema)?,
            endpoint,
            watched,
            connection: Cell::new(None),
            paused_until: Cell::new(None),
        })
    }

    pub fn context(&self) -> &'static str {
        self.context
    }

    /// One line for the context's event head, one per group and one per checkpoint:
    ///
    /// - `head <context> <position>`
    /// - `group <context> <projection> <revision> <state> <active generation> <rebuilding generation>`
    /// - `member <context> <checkpoint> <position> <marker> <fencing token> <blocked streams> <poison events>`
    ///
    /// with `-` for what is not stored. None: the context could not be read in time,
    /// or is not the database and role it should be.
    pub async fn read(&self) -> Option<Vec<String>> {
        if self
            .paused_until
            .get()
            .is_some_and(|until| Instant::now() < until)
        {
            return None;
        }
        // A read that is cut off drops its connection, which nothing else may use then.
        let lines = tokio::time::timeout(READ_LIMIT, self.ask())
            .await
            .ok()
            .flatten();
        self.paused_until
            .set(lines.is_none().then(|| Instant::now() + PAUSE));
        lines
    }

    async fn ask(&self) -> Option<Vec<String>> {
        let kept = self.connection.take();
        let connection = match kept.filter(|kept| !kept.driver.is_finished()) {
            Some(kept) => kept,
            None => {
                let (db, driver) = connect(self.endpoint.url).await.ok()?;
                let driver = tokio::spawn(async move {
                    let _ = driver.await;
                });
                Connection { db, driver }
            }
        };
        let params: [(&(dyn ToSql + Sync), Type); 5] = [
            (&self.endpoint.database, Type::TEXT),
            (&self.endpoint.role, Type::TEXT),
            (&self.context, Type::TEXT),
            (&self.watched.projections, Type::TEXT_ARRAY),
            (&self.watched.checkpoints, Type::TEXT_ARRAY),
        ];
        // Typed parameters need no named statement, which a transaction pooler could
        // prepare on one server connection and run on another.
        let rows = connection
            .db
            .client()
            .query_typed(&self.statement, &params)
            .await
            .ok()?;
        let lines = rows
            .iter()
            .map(|row| row.try_get(0).ok().filter(|line: &String| plain(line)))
            .collect::<Option<Vec<_>>>()?;
        if lines.len() != 1 + self.watched.projections.len() + self.watched.checkpoints.len() {
            return None;
        }
        self.connection.set(Some(connection));
        Some(lines)
    }
}

/// Printable words with one space between them.
fn plain(line: &str) -> bool {
    line.split(' ')
        .all(|word| !word.is_empty() && word.bytes().all(|b| b.is_ascii_graphic()))
}

/// Every table is named with its schema, since the session has no search path of its
/// own. The head is read without the append fence. It counts a position as soon as an
/// append has taken it, so it can be ahead of what a pass may read, never behind.
fn statement(schema: &str) -> Option<String> {
    if schema.is_empty()
        || !schema
            .bytes()
            .all(|b| b == b'_' || b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return None;
    }
    Some(format!(
        "WITH here AS (SELECT 1 WHERE current_database()::text = $1 AND current_user::text = $2) \
         SELECT concat_ws(' ', 'head', $3, COALESCE(pg_sequence_last_value(pg_get_serial_sequence('\"{schema}\".event_store_events', 'global_position')::regclass), 0)) AS line FROM here \
         UNION ALL \
         SELECT concat_ws(' ', 'group', $3, named.projection, COALESCE(revision.projection_revision::text, '-'), COALESCE(generation.state, '-'), COALESCE(generation.active_generation::text, '-'), COALESCE(generation.rebuilding_generation::text, '-')) \
         FROM here CROSS JOIN unnest($4) AS named(projection) \
         LEFT JOIN \"{schema}\".event_projection_group_revisions AS revision ON revision.target_context_name = $3 AND revision.projection_name = named.projection \
         LEFT JOIN \"{schema}\".event_projection_group_generations AS generation ON generation.target_context_name = $3 AND generation.projection_name = named.projection \
         UNION ALL \
         SELECT concat_ws(' ', 'member', $3, named.checkpoint, COALESCE(checkpoint.last_global_position::text, '-'), COALESCE(recovery.last_global_position::text, '-'), COALESCE(checkpoint.lease_fencing_token::text, '-'), \
         (SELECT count(*) FROM \"{schema}\".event_projection_blocked_streams WHERE projection_key = named.checkpoint AND state IN ('blocked', 'retrying')), \
         (SELECT count(*) FROM \"{schema}\".event_projection_poison_events WHERE projection_key = named.checkpoint AND state IN ('blocked', 'retrying'))) \
         FROM here CROSS JOIN unnest($5) AS named(checkpoint) \
         LEFT JOIN \"{schema}\".event_subscription_checkpoints AS checkpoint ON checkpoint.checkpoint_key = named.checkpoint \
         LEFT JOIN \"{schema}\".event_projection_recovery_markers AS recovery ON recovery.projection_kind = 'subscription' AND recovery.projection_key = named.checkpoint"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_statement_names_every_table_with_a_plain_schema() {
        let sql = statement("catalog_1").unwrap();
        assert_eq!(
            sql.matches(" event_").count(),
            0,
            "a table without its schema"
        );
        assert_eq!(sql.matches("\"catalog_1\".event_").count(), 7);
        for schema in ["", "Catalog", "a\"b", "a b", "a'b", "a.b"] {
            assert!(statement(schema).is_none(), "{schema}");
        }
    }

    #[test]
    fn only_printable_words_make_a_line() {
        assert!(plain("head 12"));
        for line in ["", "head  12", " head", "head 12\n", "member caf\u{e9} 1"] {
            assert!(!plain(line), "{line:?}");
        }
    }
}
