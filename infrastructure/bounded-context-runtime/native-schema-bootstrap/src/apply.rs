//! One database: what each bootstrap applies, then the migrations its ledger lacks.

use crate::{
    Failure, Found, Lacking, Limits, LogTables, Note,
    schema::{Database, Migration, Statement},
    session::{MADE_TWICE, Session, SqlError, Unopened, literal},
};
use std::{collections::HashSet, time::Duration};
use tokio::time::{Instant, sleep};
use tokio_postgres::SimpleQueryRow;

pub(crate) const LEDGER: &str = "bounded_context_schema_migrations";
pub(crate) const LEDGER_SQL: &str = "CREATE TABLE IF NOT EXISTS bounded_context_schema_migrations (
  migration_id text PRIMARY KEY,
  description text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)";
/// In the ledger from before the first migration of an empty database until its last one, so that a bootstrap
/// that was cut short goes on as it began. No migration can have this id: theirs begin with a date.
const BEGUN_EMPTY: &str = "begun_in_an_empty_database";
/// Which schemas the database has had whole, by their digest.
const VERSIONS_SQL: &str = "CREATE TABLE IF NOT EXISTS bounded_context_schema_versions (
  digest text PRIMARY KEY,
  schema_name text NOT NULL,
  first_applied_at timestamptz NOT NULL DEFAULT now()
)";
pub(crate) const INVALID_INDEXES_SQL: &str = "SELECT index_class.relname AS name,
       EXISTS (
         SELECT 1 FROM pg_stat_progress_create_index AS build
         WHERE build.datname = current_database()
           AND (build.relid = index_row.indrelid OR build.relid IS NULL)
       ) AS building
FROM pg_index AS index_row
JOIN pg_class AS index_class ON index_class.oid = index_row.indexrelid
WHERE NOT index_row.indisvalid
  AND index_class.relkind = 'i'
  AND index_class.relnamespace = current_schema()::regnamespace
ORDER BY index_class.relname";
/// Logs the tables that migrations and boot SQL leave unlogged, as `schema.ts` does and explains.
pub(crate) const LOG_TABLES_SQL: &str = r"DO $$
DECLARE
  next_table oid;
  is_first boolean := true;
  almost_up timestamptz := clock_timestamp() - interval '1 second' + interval '1 millisecond' * nullif(
    (SELECT setting::integer FROM pg_settings WHERE name = 'statement_timeout'), 0
  );
  passed_over oid[] := '{}';
  misses integer := 0;
  patience_ms integer := least(
    nullif((SELECT setting::integer FROM pg_settings WHERE name = 'lock_timeout'), 0),
    2000
  );
BEGIN
  LOOP
    SELECT relation.oid INTO next_table
    FROM pg_class AS relation
    WHERE relation.relnamespace = current_schema()::regnamespace
      AND relation.relkind = 'r'
      AND relation.relpersistence = 'u'
      AND relation.oid <> ALL (passed_over)
      AND obj_description(relation.oid, 'pg_class') IS DISTINCT FROM 'A schema bootstrap could not log this table in time.'
      AND NOT EXISTS (
        SELECT FROM pg_constraint AS reference
        JOIN pg_class AS referred ON referred.oid = reference.confrelid
        WHERE reference.contype = 'f'
          AND reference.conrelid = relation.oid
          AND reference.confrelid <> relation.oid
          AND referred.relpersistence = 'u'
      )
      AND (
        relation.relname <> 'event_projection_recovery_markers'
        OR NOT EXISTS (
          SELECT FROM pg_class AS other
          WHERE other.relnamespace = relation.relnamespace
            AND other.relkind = 'r'
            AND other.relpersistence = 'u'
            AND other.oid <> relation.oid
        )
      )
    ORDER BY (
      SELECT sum(part.relpages)
      FROM pg_class AS part
      WHERE part.oid IN (relation.oid, relation.reltoastrelid)
        OR part.oid IN (SELECT index_row.indexrelid FROM pg_index AS index_row WHERE index_row.indrelid = relation.oid)
    ), relation.relname
    LIMIT 1;
    EXIT WHEN next_table IS NULL;
    PERFORM set_config('lock_timeout', patience_ms::text, true);
    BEGIN
      IF misses > 0 THEN
        PERFORM pg_sleep(patience_ms * 2 / 1000.0);
      END IF;
      EXECUTE format('ALTER TABLE %s SET LOGGED', next_table::regclass);
      is_first := false;
      misses := 0;
    EXCEPTION
      WHEN lock_not_available OR deadlock_detected THEN
        misses := misses + 1;
        IF misses = 5 THEN
          passed_over := passed_over || next_table;
          is_first := false;
          misses := 0;
        END IF;
      WHEN query_canceled OR disk_full THEN
        IF is_first AND misses = 0 AND clock_timestamp() > almost_up AND SQLSTATE = '57014' THEN
          BEGIN
            EXECUTE format(
              'COMMENT ON TABLE %s IS %L',
              next_table::regclass,
              'A schema bootstrap could not log this table in time.'
            );
          EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
            NULL;
          END;
        END IF;
        EXIT;
    END;
    COMMIT;
  END LOOP;
END $$;";
pub(crate) const UNLOGGED_TABLES_SQL: &str = "SELECT relation.relname AS name,
  obj_description(relation.oid, 'pg_class') IS NOT DISTINCT FROM 'A schema bootstrap could not log this table in time.'
    AS is_given_up
FROM pg_class AS relation
WHERE relation.relnamespace = current_schema()::regnamespace
  AND relation.relkind = 'r'
  AND relation.relpersistence = 'u'
ORDER BY relation.relname";
/// The oldest sessions that hold a table lock. Another role's session hides its age and statement. A statement
/// ends at its first quoted value, because the log can be public.
pub(crate) const LOCK_HOLDERS_SQL: &str = r#"SELECT activity.pid, activity.usename AS role, activity.state,
       activity.wait_event_type || ':' || activity.wait_event AS "waitingFor",
       round(extract(epoch FROM now() - activity.xact_start))::integer AS "openForSeconds",
       array_agg(DISTINCT lock.relation::regclass::text || ' ' || lock.mode) AS locks,
       left(regexp_replace(regexp_replace(activity.query, '(''|\$[^0-9]).*', '...'), '\s+', ' ', 'g'), 200) AS statement
FROM pg_locks AS lock
JOIN pg_stat_activity AS activity ON activity.pid = lock.pid
JOIN pg_class AS relation ON relation.oid = lock.relation
WHERE lock.granted
  AND lock.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND relation.relkind IN ('r', 'p')
  AND relation.relnamespace = current_schema()::regnamespace
  AND lock.pid <> pg_backend_pid()
GROUP BY activity.pid, activity.usename, activity.state, activity.wait_event_type, activity.wait_event,
         activity.xact_start, activity.query
ORDER BY activity.xact_start NULLS LAST
LIMIT 5"#;

/// Every table here but those an extension brought.
const TABLES_SQL: &str = "SELECT quote_ident(relation.relname)
FROM pg_class AS relation
WHERE relation.relkind IN ('r', 'p')
  AND relation.relnamespace = current_schema()::regnamespace
  AND NOT EXISTS (
    SELECT FROM pg_depend AS part
    WHERE part.classid = 'pg_class'::regclass AND part.objid = relation.oid AND part.deptype = 'e'
  )
ORDER BY relation.relname";

/// Waits for whoever is storing an event, and keeps others from storing one until the transaction ends.
const NO_NEW_EVENT_SQL: &str = "LOCK TABLE event_store_events IN SHARE MODE";

/// Waits for a session that is still at work here. Its key is another one than the bootstrap's own lock, which
/// one of these databases holds in a session of its own.
const ALONE_SQL: &str = "SELECT pg_advisory_lock(hashtextextended('chase_sets_schema_bootstrap_work:' || current_database(), 0))";

const FIRST_DELAY: Duration = Duration::from_secs(1);
const LONGEST_DELAY: Duration = Duration::from_secs(15);

/// How often two may make the same thing at the same moment.
const MADE_TWICE_TIMES: u32 = 5;

/// How long the next try waits. The odd part keeps two bootstraps from meeting again each time.
fn delay(attempt: u32) -> Duration {
    let doubled = FIRST_DELAY.saturating_mul(2_u32.saturating_pow(attempt - 1));
    let odd = Duration::from_millis(u64::from(attempt) * 137 % 500);
    doubled.min(LONGEST_DELAY) + odd
}

/// What a bootstrap would find here now. It takes no lock and does not wait for one, so it may be asked at any time.
pub(crate) async fn find(
    database: &Database,
    url: &str,
    patience: Duration,
) -> Result<Found, Failure> {
    let name = || database.name.clone();
    let session = Session::read_only(url, patience)
        .await
        .map_err(|unopened| match unopened {
            Unopened::Connection(error) => Failure::Connection {
                database: name(),
                error,
            },
            Unopened::Sql(error) => Failure::Sql {
                database: name(),
                migration: None,
                error,
            },
        })?;
    let run = Run {
        session: &session,
        database,
    };
    let ledger = run.ledger().await.map_err(run.failed(None))?;
    let is_filled = run.is_filled(&ledger).await.map_err(run.failed(None))?;
    Ok(found(database, &ledger, is_filled))
}

fn found(database: &Database, ledger: &HashSet<String>, is_filled: bool) -> Found {
    let known: HashSet<_> = database
        .migrations
        .iter()
        .map(|migration| migration.id.as_str())
        .chain([BEGUN_EMPTY])
        .collect();
    let mut unknown: Vec<_> = ledger
        .iter()
        .filter(|id| !known.contains(id.as_str()))
        .cloned()
        .collect();
    unknown.sort_unstable();
    Found {
        database: database.name.clone(),
        missing: database
            .migrations
            .iter()
            .filter(|migration| !ledger.contains(&migration.id))
            .map(|migration| migration.id.clone())
            .collect(),
        needs_typescript: match standing(database, ledger, is_filled) {
            Standing::NeedsTypeScript(migrations) => migrations,
            Standing::Open | Standing::Empty => Vec::new(),
        },
        unknown,
    }
}

/// The migrations that need TypeScript here, if any. Changes nothing.
pub(crate) async fn look(
    database: &Database,
    url: &str,
    limits: &Limits,
    note: &impl Fn(Note),
) -> Result<Option<Lacking>, Failure> {
    tried(database, url, limits, note, async |run| {
        let (standing, _) = run.standing(limits).await.map_err(run.failed(None))?;
        Ok(match standing {
            Standing::NeedsTypeScript(migrations) => Some(run.lacking(migrations)),
            Standing::Open | Standing::Empty => None,
        })
    })
    .await
}

pub(crate) async fn database(
    database: &Database,
    url: &str,
    limits: &Limits,
    bootstrap_started: Instant,
    note: &impl Fn(Note),
) -> Result<(), Failure> {
    let started = Instant::now();
    let mut applied = Vec::new();
    tried(database, url, limits, note, async |run| {
        run.apply(limits, bootstrap_started, &mut applied, note)
            .await
    })
    .await?;
    note(Note::Done {
        database: database.name.clone(),
        migrations: applied,
        took: started.elapsed(),
    });
    Ok(())
}

/// `work` in a session of its own, and again in another one when something passing was in the way.
async fn tried<T>(
    database: &Database,
    url: &str,
    limits: &Limits,
    note: &impl Fn(Note),
    mut work: impl AsyncFnMut(&Run<'_>) -> Result<T, Failure>,
) -> Result<T, Failure> {
    let started = Instant::now();
    let mut attempt = 0;
    let mut made_twice = 0;
    loop {
        attempt += 1;
        let session = Session::open(url)
            .await
            .map_err(|error| Failure::Connection {
                database: database.name.clone(),
                error,
            })?;
        let run = Run {
            session: &session,
            database,
        };
        let failure = match work(&run).await {
            Ok(done) => return Ok(done),
            Err(failure) => failure,
        };
        let Failure::Sql { error, .. } = &failure else {
            return Err(failure);
        };
        let Some(condition) = error.passing() else {
            return Err(failure);
        };
        if condition == MADE_TWICE {
            made_twice += 1;
            if made_twice == MADE_TWICE_TIMES {
                return Err(failure);
            }
        }
        if condition == "lock_timeout" {
            run.tell_lock_holders(note).await;
        }
        let remaining = limits.retry_for.saturating_sub(started.elapsed());
        note(Note::Retry {
            database: database.name.clone(),
            condition,
            code: error.code.clone().unwrap_or_default(),
            attempt,
            remaining,
        });
        // Its settings and what it may still hold end with it.
        drop(session);
        sleep(delay(attempt).min(remaining)).await;
        if started.elapsed() >= limits.retry_for {
            return Err(Failure::TimeUp {
                database: database.name.clone(),
                attempts: attempt,
                condition,
                last: Box::new(failure),
            });
        }
    }
}

/// What a database without some of its migrations is to a bootstrap that runs no TypeScript.
#[derive(Debug, Eq, PartialEq)]
enum Standing {
    /// Nothing that is missing runs TypeScript, or this began while the database was empty.
    Open,
    /// It is empty, and that has to be recorded first.
    Empty,
    /// It is not, and these are missing.
    NeedsTypeScript(Vec<String>),
}

fn standing(database: &Database, ledger: &HashSet<String>, is_filled: bool) -> Standing {
    let missing = |migration: &&Migration| !ledger.contains(&migration.id);
    let steps: Vec<_> = database
        .migrations
        .iter()
        .filter(|migration| migration.when_empty.is_some())
        .filter(missing)
        .map(|migration| migration.id.clone())
        .collect();
    if steps.is_empty() {
        Standing::Open
    } else if is_filled {
        Standing::NeedsTypeScript(steps)
    } else if ledger.contains(BEGUN_EMPTY) {
        Standing::Open
    } else if ledger.is_empty() {
        Standing::Empty
    } else {
        Standing::NeedsTypeScript(steps)
    }
}

struct Run<'a> {
    session: &'a Session,
    database: &'a Database,
}

impl Run<'_> {
    fn failed(&self, migration: Option<&Migration>) -> impl Fn(SqlError) -> Failure {
        let database = self.database.name.clone();
        let migration = migration.map(|migration| migration.id.clone());
        move |error| Failure::Sql {
            database: database.clone(),
            migration: migration.clone(),
            error,
        }
    }

    fn lacking(&self, migrations: Vec<String>) -> Lacking {
        Lacking {
            database: self.database.name.clone(),
            migrations,
        }
    }

    async fn apply(
        &self,
        limits: &Limits,
        bootstrap_started: Instant,
        applied: &mut Vec<String>,
        note: &impl Fn(Note),
    ) -> Result<(), Failure> {
        let failed = self.failed(None);
        let Self { session, database } = self;
        let (standing, ledger) = self.standing(limits).await.map_err(&failed)?;
        let is_empty = match standing {
            Standing::Open => false,
            Standing::Empty => true,
            Standing::NeedsTypeScript(migrations) => {
                return Err(Failure::NeedsTypeScript(vec![self.lacking(migrations)]));
            }
        };
        // A migration that records itself also makes the ledger, under the lock that everybody who applies it takes.
        if !database
            .migrations
            .iter()
            .all(|migration| migration.records_itself)
        {
            session.execute(LEDGER_SQL).await.map_err(&failed)?;
        }
        if is_empty {
            let begun = record(BEGUN_EMPTY, "The first bootstrap of this database goes on.");
            session.execute(&begun).await.map_err(&failed)?;
        }

        session.execute(&database.sql).await.map_err(&failed)?;
        for migration in &database.migrations {
            if !ledger.contains(&migration.id) && self.migrate(migration).await? {
                applied.push(migration.id.clone());
            }
        }
        if let Some(times) = limits.log_tables {
            let left = self.log_tables(times, bootstrap_started).await;
            let (given_up, left) = left.map_err(&failed)?;
            if !given_up.is_empty() || !left.is_empty() {
                note(Note::Unlogged {
                    database: database.name.clone(),
                    given_up,
                    left,
                });
            }
        }
        for (name, is_building) in self.invalid_indexes().await.map_err(&failed)? {
            if !is_building {
                note(Note::InvalidIndex(name));
            }
        }
        self.finish().await.map_err(&failed)
    }

    /// The tables that stay unlogged: those that no bootstrap tries again, and the others.
    async fn log_tables(
        &self,
        times: LogTables,
        started: Instant,
    ) -> Result<(Vec<String>, Vec<String>), SqlError> {
        let before = self.unlogged_tables().await?;
        let is_none = before.0.is_empty() && before.1.is_empty();
        if is_none || started.elapsed() >= times.begin_within {
            return Ok(before);
        }
        let time = times.end_after.saturating_sub(started.elapsed());
        let time = time.as_millis().max(1);
        let limit = format!("SET statement_timeout TO '{time}ms'");
        self.session.execute(&limit).await?;
        match self.session.execute(LOG_TABLES_SQL).await {
            // The time can also be up between two tables.
            Err(error) if error.code.as_deref() != Some("57014") => return Err(error),
            _ => {}
        }
        self.session.execute("RESET statement_timeout").await?;
        self.unlogged_tables().await
    }

    async fn unlogged_tables(&self) -> Result<(Vec<String>, Vec<String>), SqlError> {
        let rows = self.session.rows(UNLOGGED_TABLES_SQL).await?;
        let (given_up, left): (Vec<_>, Vec<_>) =
            rows.iter().partition(|row| row.get(1) == Some("t"));
        let names = |rows: Vec<&SimpleQueryRow>| {
            let names = rows.iter().filter_map(|row| row.get(0));
            names.map(str::to_owned).collect()
        };
        Ok((names(given_up), names(left)))
    }

    /// What the database is, and its ledger. From here on no other native bootstrap is at work in it.
    async fn standing(&self, limits: &Limits) -> Result<(Standing, HashSet<String>), SqlError> {
        let table_lock = limits.table_lock.as_millis();
        self.session
            .execute(&format!("SET lock_timeout TO '{table_lock}ms'"))
            .await?;
        // A server works on a statement to its end, also when the bootstrap that sent it is gone.
        self.session.execute(ALONE_SQL).await?;
        let ledger = self.ledger().await?;
        let is_filled = self.is_filled(&ledger).await?;
        Ok((standing(self.database, &ledger, is_filled), ledger))
    }

    /// The digest is there only once the whole schema is.
    async fn finish(&self) -> Result<(), SqlError> {
        let sql = format!(
            "DELETE FROM {LEDGER} WHERE migration_id = {};
{VERSIONS_SQL};
INSERT INTO bounded_context_schema_versions (digest, schema_name) VALUES ({}, {}) ON CONFLICT (digest) DO NOTHING",
            literal(BEGUN_EMPTY),
            literal(&self.database.digest),
            literal(&self.database.name)
        );
        self.session.execute(&sql).await
    }

    async fn ledger(&self) -> Result<HashSet<String>, SqlError> {
        if !self.has_table(LEDGER).await? {
            return Ok(HashSet::new());
        }
        let sql = format!("SELECT migration_id FROM {LEDGER}");
        let rows = self.session.rows(&sql).await?;
        Ok(rows
            .iter()
            .filter_map(|row| row.get(0).map(str::to_owned))
            .collect())
    }

    /// Whether it holds what a migration may have to convert. Without a ledger that is any row at all: a restore may
    /// have brought tables without their events. With one, each bootstrap has stored rows of its own.
    async fn is_filled(&self, ledger: &HashSet<String>) -> Result<bool, SqlError> {
        Ok(self.has_event().await? || (ledger.is_empty() && self.has_row().await?))
    }

    async fn has_row(&self) -> Result<bool, SqlError> {
        let tables = self.session.rows(TABLES_SQL).await?;
        let any: Vec<_> = tables
            .iter()
            .filter_map(|row| row.get(0))
            .map(|table| format!("EXISTS (SELECT FROM {table})"))
            .collect();
        if any.is_empty() {
            return Ok(false);
        }
        self.session
            .is(&format!("SELECT {}", any.join(" OR ")))
            .await
    }

    async fn has_event(&self) -> Result<bool, SqlError> {
        if !self.has_table("event_store_events").await? {
            return Ok(false);
        }
        let sql = "SELECT EXISTS (SELECT FROM event_store_events)";
        self.session.is(sql).await
    }

    async fn has_table(&self, name: &str) -> Result<bool, SqlError> {
        let sql = format!("SELECT to_regclass({}) IS NOT NULL", literal(name));
        self.session.is(&sql).await
    }

    /// Whether this was the one to apply it.
    async fn migrate(&self, migration: &Migration) -> Result<bool, Failure> {
        let failed = self.failed(Some(migration));
        if migration.records_itself {
            for statement in &migration.statements {
                self.statement(migration, statement).await?;
            }
            return Ok(true);
        }
        // Somebody without the lock may have been here since the ledger was read.
        let recorded = format!(
            "SELECT EXISTS (SELECT FROM {LEDGER} WHERE migration_id = {})",
            literal(&migration.id)
        );
        if self.session.is(&recorded).await.map_err(&failed)? {
            return Ok(false);
        }
        let Some(when_empty) = &migration.when_empty else {
            for statement in &migration.statements {
                self.statement(migration, statement).await?;
            }
            let row = record(&migration.id, &migration.description);
            self.session.execute(&row).await.map_err(&failed)?;
            return Ok(true);
        };

        self.session.execute("BEGIN").await.map_err(&failed)?;
        let done = self.in_transaction(migration, when_empty).await;
        // Nothing before it failed, so the server cannot answer it with a rollback.
        let done = match done {
            Ok(()) => self.session.execute("COMMIT").await.map_err(&failed),
            Err(failure) => Err(failure),
        };
        if done.is_err() {
            // The session also ends with this failure, which does the same if this fails.
            let _ = self.session.execute("ROLLBACK").await;
        }
        done.map(|()| true)
    }

    async fn in_transaction(
        &self,
        migration: &Migration,
        when_empty: &[String],
    ) -> Result<(), Failure> {
        let failed = self.failed(Some(migration));
        // What each bootstrap applies comes before the migrations and makes this table, where the context has one.
        if self
            .has_table("event_store_events")
            .await
            .map_err(&failed)?
        {
            self.session
                .execute(NO_NEW_EVENT_SQL)
                .await
                .map_err(&failed)?;
        }
        if self.has_event().await.map_err(&failed)? {
            return Err(Failure::NoLongerEmpty {
                database: self.database.name.clone(),
                migration: migration.id.clone(),
            });
        }
        let statements = migration.statements.iter().map(|statement| &statement.sql);
        for sql in when_empty.iter().chain(statements) {
            self.session.execute(sql).await.map_err(&failed)?;
        }
        let row = record(&migration.id, &migration.description);
        self.session.execute(&row).await.map_err(&failed)
    }

    async fn statement(&self, migration: &Migration, statement: &Statement) -> Result<(), Failure> {
        let failed = self.failed(Some(migration));
        let Some(index) = &statement.builds else {
            return self.session.execute(&statement.sql).await.map_err(&failed);
        };
        // A build that was interrupted leaves an invalid index, which IF NOT EXISTS would accept as done.
        let invalid = self.invalid_indexes().await.map_err(&failed)?;
        if invalid.contains(&(index.clone(), false)) {
            let name = index.replace('"', "\"\"");
            let drop = format!("DROP INDEX CONCURRENTLY IF EXISTS \"{name}\"");
            self.session.execute(&drop).await.map_err(&failed)?;
        }
        self.session
            .execute(&statement.sql)
            .await
            .map_err(&failed)?;
        let invalid = self.invalid_indexes().await.map_err(&failed)?;
        if invalid.iter().any(|(name, _)| name == index) {
            return Err(Failure::IndexInvalid {
                database: self.database.name.clone(),
                migration: migration.id.clone(),
                index: index.clone(),
            });
        }
        Ok(())
    }

    /// By name, and whether one is being built. A build of another role hides its table, so it counts as
    /// building every index.
    async fn invalid_indexes(&self) -> Result<Vec<(String, bool)>, SqlError> {
        let rows = self.session.rows(INVALID_INDEXES_SQL).await?;
        Ok(rows
            .iter()
            .filter_map(|row| Some((row.get(0)?.to_owned(), row.get(1) == Some("t"))))
            .collect())
    }

    /// One of them is most likely the one that was waited for.
    async fn tell_lock_holders(&self, note: &impl Fn(Note)) {
        let sql = format!("SELECT row_to_json(session)::text FROM ({LOCK_HOLDERS_SQL}) AS session");
        // The timeout itself is what the bootstrap reports.
        for row in self.session.rows(&sql).await.unwrap_or_default() {
            if let Some(session) = row.get(0) {
                note(Note::LockHolder(session.to_owned()));
            }
        }
    }
}

fn record(id: &str, description: &str) -> String {
    format!(
        "INSERT INTO {LEDGER} (migration_id, description, applied_at) VALUES ({}, {}, now())",
        literal(id),
        literal(description)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::tests::exported;

    fn ledger(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|id| (*id).to_owned()).collect()
    }

    #[test]
    fn only_an_empty_database_or_one_begun_as_one_goes_without_typescript() {
        let database: Database = serde_json::from_value(exported()).unwrap();
        let of = |ids: &[&str], is_filled| standing(&database, &ledger(ids), is_filled);
        let refused = Standing::NeedsTypeScript(vec!["b".to_owned()]);

        assert_eq!(of(&[], false), Standing::Empty);
        assert_eq!(of(&[BEGUN_EMPTY, "a"], false), Standing::Open);
        assert_eq!(of(&["a", "b"], true), Standing::Open);
        assert_eq!(of(&["b"], false), Standing::Open);

        assert_eq!(of(&[], true), refused);
        assert_eq!(of(&["a"], false), refused);
        assert_eq!(of(&["something else"], false), refused);
        assert_eq!(of(&[BEGUN_EMPTY, "a"], true), refused);
    }

    #[test]
    fn a_look_names_what_is_missing_what_needs_typescript_and_what_the_file_does_not_have() {
        let database: Database = serde_json::from_value(exported()).unwrap();
        let of = |ids: &[&str], is_filled| {
            let found = found(&database, &ledger(ids), is_filled);
            assert_eq!(found.database, database.name);
            (found.missing, found.needs_typescript, found.unknown)
        };
        let names = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();

        assert_eq!(of(&[], false), (names(&["a", "b", "c"]), vec![], vec![]));
        assert_eq!(
            of(&["a", "c"], true),
            (names(&["b"]), names(&["b"]), vec![])
        );
        assert_eq!(of(&["b"], true), (names(&["a", "c"]), vec![], vec![]));
        assert_eq!(
            of(&["z", "a", "b", "y", "c"], true),
            (vec![], vec![], names(&["y", "z"]))
        );
        assert_eq!(
            of(&[BEGUN_EMPTY, "a"], false),
            (names(&["b", "c"]), vec![], vec![])
        );
    }

    #[test]
    fn each_try_waits_longer_up_to_a_quarter_of_a_minute() {
        let waits: Vec<_> = (1..=6).map(|attempt| delay(attempt).as_millis()).collect();
        assert_eq!(waits, [1_137, 2_274, 4_411, 8_048, 15_185, 15_322]);
        assert!(delay(4_000).as_secs() == 15);
    }
}
