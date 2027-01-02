//! Applies every database's schema without TypeScript, as `infrastructure/bounded-context-runtime/schema.ts`
//! and `infrastructure/platform-runtime/control-plane.ts` do. The README has the rules and the differences.

mod apply;
#[cfg(test)]
mod incumbent_tests;
mod lock;
mod schema;
mod session;

pub use chase_sets_managed_postgres::ConnectionError;
pub use schema::{Database, Migration, Schema, Statement, Unreadable};
pub use session::SqlError;

use std::{convert::Infallible, fmt, time::Duration};
use tokio::time::Instant;

/// How long is waited for whom.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// For another bootstrap to finish.
    pub lock_wait: Duration,
    /// For the answer whether the lock is free.
    pub lock_answer: Duration,
    /// For another session's lock on a table, each time.
    pub table_lock: Duration,
    /// For one database, over all tries, when others are in the way.
    pub retry_for: Duration,
    /// For logging the tables that are still unlogged. None only tells which they are.
    pub log_tables: Option<LogTables>,
}

/// From the start of the bootstrap.
#[derive(Clone, Copy, Debug)]
pub struct LogTables {
    /// No further database's tables are begun after this.
    pub begin_within: Duration,
    /// The work on them ends here, also in the middle of a table.
    pub end_after: Duration,
}

impl LogTables {
    /// As long as the TypeScript bootstrap takes in a deployment.
    pub const IN_A_RELEASE: Self = Self {
        begin_within: Duration::from_secs(180),
        end_after: Duration::from_secs(540),
    };
}

impl Default for Limits {
    /// Those of the TypeScript bootstrap in a deployment that did not ask for its tables to be logged.
    fn default() -> Self {
        Self {
            lock_wait: Duration::from_secs(300),
            lock_answer: Duration::from_secs(15),
            table_lock: Duration::from_secs(5),
            retry_for: Duration::from_secs(300),
            log_tables: None,
        }
    }
}

/// What happened on the way. Its text is a line of the log.
#[derive(Debug, Eq, PartialEq)]
pub enum Note {
    /// The lock was free, or became so after some tries.
    Locked { attempts: u32 },
    /// Something passing was in the way. The database is tried again.
    Retry {
        database: String,
        condition: &'static str,
        code: String,
        attempt: u32,
        remaining: Duration,
    },
    /// A session that holds table locks, as JSON.
    LockHolder(String),
    /// An index that no query uses.
    InvalidIndex(String),
    /// Tables that a crash still empties.
    Unlogged {
        database: String,
        /// Too slow to log in a release. No bootstrap tries them again.
        given_up: Vec<String>,
        left: Vec<String>,
        /// The next bootstrap goes on with those left. Where it is not, they stay as they are.
        is_asked_to_log: bool,
    },
    /// The database has its schema. `migrations` are those it did not have before.
    Done {
        database: String,
        migrations: Vec<String>,
        took: Duration,
    },
}

impl fmt::Display for Note {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Locked { attempts } => {
                write!(
                    f,
                    "Schema bootstrap has the lock after {attempts} attempts."
                )
            }
            Self::Retry {
                database,
                condition,
                code,
                attempt,
                remaining,
            } => write!(
                f,
                "Schema bootstrap retryable failure: database={database} condition={condition} code={code} attempt={attempt} remainingBudgetMs={}.",
                remaining.as_millis()
            ),
            Self::LockHolder(session) => write!(
                f,
                "Schema bootstrap found a session that holds table locks: {session}"
            ),
            Self::InvalidIndex(name) => write!(
                f,
                "Schema bootstrap found invalid index {name}. Queries do not use it. Rebuild it with REINDEX INDEX CONCURRENTLY, or drop it if its name ends in _ccnew or _ccold."
            ),
            Self::Unlogged {
                database,
                given_up,
                left,
                is_asked_to_log,
            } => {
                // The deployment finds the line by its beginning, and schema.ts says the same.
                write!(
                    f,
                    "[unlogged-tables] {database}: {} left, which a database crash empties.",
                    given_up.len() + left.len()
                )?;
                if !given_up.is_empty() {
                    write!(
                        f,
                        " Too slow to log in a release, and no later one tries again: {}.",
                        given_up.join(", ")
                    )?;
                }
                if !left.is_empty() {
                    let first = &left[..left.len().min(5)];
                    let why = if *is_asked_to_log {
                        "Left to the next release"
                    } else {
                        "Not logged here"
                    };
                    write!(f, " {why}: {}", first.join(", "))?;
                    if left.len() > first.len() {
                        write!(f, " and {} more", left.len() - first.len())?;
                    }
                    f.write_str(".")?;
                }
                Ok(())
            }
            Self::Done {
                database,
                migrations,
                took,
            } => {
                write!(
                    f,
                    "Schema bootstrap finished {database} in {} ms with {} new migrations",
                    took.as_millis(),
                    migrations.len()
                )?;
                if !migrations.is_empty() {
                    write!(f, ": {}", migrations.join(", "))?;
                }
                f.write_str(".")
            }
        }
    }
}

/// A database and the migrations it lacks.
#[derive(Debug, Eq, PartialEq)]
pub struct Lacking {
    pub database: String,
    pub migrations: Vec<String>,
}

/// What a bootstrap would find in a database.
#[derive(Debug, Eq, PartialEq)]
pub struct Found {
    pub database: String,
    /// The migrations it lacks, in the order they would be applied.
    pub missing: Vec<String>,
    /// Those of them that need TypeScript here, so that [`bootstrap`] would stop.
    pub needs_typescript: Vec<String>,
    /// Rows of its ledger that the file does not have, such as those of a later release.
    pub unknown: Vec<String>,
}

/// Why the bootstrap stopped. What it had finished stays, and another run goes on from there.
#[derive(Debug, Eq, PartialEq)]
pub enum Failure {
    /// No address was given for this database.
    NoAddress(String),
    Connection {
        database: String,
        error: ConnectionError,
    },
    /// Another bootstrap kept the lock.
    Locked {
        attempts: u32,
        waited: Duration,
    },
    /// The lock could not be asked for.
    Lock(SqlError),
    LockAnswer(Duration),
    /// The session with the lock ended, so another bootstrap could begin.
    LockLost,
    /// These databases are not empty, and these migrations need TypeScript there. Nothing in them was changed.
    NeedsTypeScript(Vec<Lacking>),
    /// The first bootstrap of an empty database did not finish, and since then somebody stored an event.
    NoLongerEmpty {
        database: String,
        migration: String,
    },
    /// A concurrent build ended and left an index that no query uses.
    IndexInvalid {
        database: String,
        migration: String,
        index: String,
    },
    /// `migration` is None for what each bootstrap applies.
    Sql {
        database: String,
        migration: Option<String>,
        error: SqlError,
    },
    /// Others were in the way until the time was up.
    TimeUp {
        database: String,
        attempts: u32,
        condition: &'static str,
        last: Box<Failure>,
    },
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoAddress(database) => write!(f, "{database} has no database address"),
            Self::Connection { database, error } => {
                write!(f, "{database} could not be reached: {error:?}")
            }
            Self::Locked { attempts, waited } => write!(
                f,
                "Schema bootstrap lock was not acquired within {} ms after {attempts} attempts. Another deploy may still be applying schema changes; retry after it finishes.",
                waited.as_millis()
            ),
            Self::Lock(error) => write!(f, "the schema bootstrap lock failed: {error}"),
            Self::LockAnswer(after) => write!(
                f,
                "Schema bootstrap advisory lock query exceeded {} ms",
                after.as_millis()
            ),
            Self::LockLost => f.write_str("the session with the schema bootstrap lock ended"),
            Self::NeedsTypeScript(databases) => {
                for Lacking {
                    database,
                    migrations,
                } in databases
                {
                    write!(
                        f,
                        "{database} is not empty and lacks migrations that run TypeScript: {}. ",
                        migrations.join(", ")
                    )?;
                }
                f.write_str("The TypeScript bootstrap has to apply them; nothing was changed there")
            }
            Self::NoLongerEmpty {
                database,
                migration,
            } => write!(
                f,
                "{database} got an event before its first bootstrap finished, so {migration} needs the TypeScript bootstrap"
            ),
            Self::IndexInvalid {
                database,
                migration,
                index,
            } => write!(
                f,
                "Schema migration {migration} of {database} left index {index} invalid, so it is not recorded"
            ),
            Self::Sql {
                database,
                migration,
                error,
            } => match migration {
                Some(migration) => {
                    write!(
                        f,
                        "schema migration {migration} of {database} failed: {error}"
                    )
                }
                None => write!(f, "the schema of {database} failed: {error}"),
            },
            Self::TimeUp {
                database,
                attempts,
                condition,
                last,
            } => write!(
                f,
                "Schema bootstrap of {database} hit PostgreSQL {condition} for {attempts} attempts. Another database session may be holding a relation lock; retry the deploy after the lock clears. Last: {last}"
            ),
        }
    }
}

impl std::error::Error for Failure {}

/// Looks at every database and changes none: the server refuses each write of these sessions, and they hold nothing
/// once a short read is done. `tell` gets one answer for each database, also after one that could not be read.
/// `patience` is for each statement, and half of it for a lock.
pub async fn look(
    schema: &Schema,
    url_of: impl Fn(&str) -> Option<String>,
    patience: Duration,
    mut tell: impl FnMut(Result<Found, Failure>),
) {
    for database in std::iter::once(&schema.control).chain(&schema.contexts) {
        tell(match url_of(&database.name) {
            Some(url) => apply::find(database, &url, patience).await,
            None => Err(Failure::NoAddress(database.name.clone())),
        });
    }
}

/// Applies the control plane's schema and then every context's, one after another, while the database at
/// `lock_url` holds the lock that the TypeScript bootstrap takes as well. `url_of` gives a database's address
/// by the name the file has for it.
pub async fn bootstrap(
    schema: &Schema,
    lock_url: &str,
    url_of: impl Fn(&str) -> Option<String>,
    limits: &Limits,
    note: impl Fn(Note),
) -> Result<(), Failure> {
    let nothing = async { Ok::<_, Infallible>(()) };
    match bootstrap_then(schema, lock_url, url_of, limits, note, nothing).await? {
        Ok(()) => Ok(()),
        Err(never) => match never {},
    }
}

/// As [`bootstrap`], and then `next` while the lock is still held. What becomes of `next` is told inside. It is
/// dropped where it stands when the lock is lost.
pub async fn bootstrap_then<E>(
    schema: &Schema,
    lock_url: &str,
    url_of: impl Fn(&str) -> Option<String>,
    limits: &Limits,
    note: impl Fn(Note),
    next: impl Future<Output = Result<(), E>>,
) -> Result<Result<(), E>, Failure> {
    let started = Instant::now();
    // Before anything is changed, so a missing address does not leave half of them done.
    let mut targets = Vec::new();
    for database in std::iter::once(&schema.control).chain(&schema.contexts) {
        let url =
            url_of(&database.name).ok_or_else(|| Failure::NoAddress(database.name.clone()))?;
        targets.push((database, url));
    }
    let mut lock = lock::Lock::acquire(lock_url, limits, &note).await?;
    let work = async {
        // Of all of them first, so that a bootstrap that TypeScript has to do changes nothing. Each is asked again at
        // its turn, because somebody may store an event until then.
        let mut lacking = Vec::new();
        for (database, url) in &targets {
            lacking.extend(apply::look(database, url, limits, &note).await?);
        }
        if !lacking.is_empty() {
            return Err(Failure::NeedsTypeScript(lacking));
        }
        for (database, url) in &targets {
            apply::database(database, url, limits, started, &note).await?;
        }
        Ok(next.await)
    };
    let done = tokio::select! {
        biased;
        () = lock.lost() => return Err(Failure::LockLost),
        done = work => done,
    };
    lock.release().await;
    done
}
