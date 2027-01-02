//! What a schedule reads and writes, over connections that may go through a transaction
//! pooler: every statement names its parameters' types instead of being prepared, and
//! nothing is set on a session. A pass itself needs direct sessions and opens its own.
use crate::admission::Leases;
use crate::decide::{Group, Standing, Stored, StoredMember};
use crate::recent::{FURTHEST, Recent};
use crate::schedule::Store;
use crate::status::runner_state;
use crate::{Cause, Failure};
use chase_sets_managed_postgres::{ConnectionError, ManagedClient, connect};
use chase_sets_platform_runtime::{
    CheckpointReadyBinding, CheckpointReadyErrorCause as At, CheckpointReadyRow,
    CheckpointReadyTransaction, PollCheckpoint, RunnerStatusBindings, WorkerLease,
    WorkerLeaseAcquireError, WorkerLeaseRequest, WorkerLeaseRow, record_poll_checkpoint_ready,
};
use serde_json::{Map, Value};
use std::time::Duration;
use time::OffsetDateTime;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_postgres::types::{FromSql, ToSql, Type};
use tokio_postgres::{Client, Row};

pub mod operations;
pub mod upkeep;
pub mod wakes;

/// What the read of a whole context may take, with the wait for its connection. The server
/// gets the same limit for each statement: one whose caller has gone would otherwise run or
/// wait on there, for as long as it takes, with every lock it has.
const TICK_LIMIT: Duration = Duration::from_secs(5);
/// The same for one step of a turn.
const STEP_LIMIT: Duration = Duration::from_secs(10);
/// What publishing a blocked rebuild may keep the group's lease for.
const BLOCKED_LEASE_MS: u64 = 30_000;
/// What moving a group's checkpoints may keep its lease for: longer than the answers to the
/// lease and to the move after it take at most.
const ADVANCE_LEASE_MS: u64 = 30_000;
/// How long the move waits for the rows of another transaction.
const ADVANCE_PATIENCE: &str = "500ms";

/// One database behind its pooler, and who it must answer as.
#[derive(Debug, Clone, Copy)]
pub struct Address<'a> {
    pub url: &'a str,
    pub database: &'a str,
    pub role: &'a str,
    pub schema: &'a str,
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

/// One connection, kept between uses. One caller at a time: a transaction and another
/// caller's statement must never share it.
struct Pooled<'a> {
    address: Address<'a>,
    kept: Mutex<Option<Connection>>,
}

impl<'a> Pooled<'a> {
    fn new(address: Address<'a>) -> Self {
        Self {
            address,
            kept: Mutex::new(None),
        }
    }

    /// `limit` includes the wait for another caller. Whatever fails or is cut off costs the
    /// connection, which nothing else may use then.
    async fn with<T>(
        &self,
        limit: Duration,
        work: impl AsyncFnOnce(&Session<'_>) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        timeout(limit, async {
            let mut kept = self.kept.lock().await;
            let connection = match kept.take().filter(|kept| !kept.driver.is_finished()) {
                Some(connection) => connection,
                None => self.open(limit).await?,
            };
            let client = connection.db.client();
            let done = work(&Session { client, limit }).await?;
            *kept = Some(connection);
            Ok(done)
        })
        .await
        .unwrap_or(Err(Cause::Deadline.into()))
    }

    async fn open(&self, limit: Duration) -> Result<Connection, Failure> {
        let opened = connect(self.address.url).await;
        let (db, driver) = opened.map_err(|error| Failure::from(cause(&error)))?;
        let connection = Connection {
            db,
            driver: tokio::spawn(async move {
                let _ = driver.await;
            }),
        };
        let client = connection.db.client();
        let here = query(
            &Session { client, limit },
            "SELECT current_database()::text = $1 AND current_user::text = $2",
            &[
                (&self.address.database, Type::TEXT),
                (&self.address.role, Type::TEXT),
            ],
        )
        .await?;
        match here.first().map(|row| cell(row, 0)) {
            Some(Ok(true)) => Ok(connection),
            _ => Err(Cause::Refused.into()),
        }
    }
}

/// A connection for what no turn waits for, such as what a status page shows. It is kept between uses
/// and shares nothing with those that hold leases.
pub struct Reader<'a> {
    pooled: Pooled<'a>,
}

impl<'a> Reader<'a> {
    pub fn new(address: Address<'a>) -> Self {
        let pooled = Pooled::new(address);
        Self { pooled }
    }

    pub async fn rows(&self, sql: &'static str) -> Result<Vec<Row>, Failure> {
        let read = async |db: &Session<'_>| query(db, sql, &[]).await;
        self.pooled.with(TICK_LIMIT, read).await
    }

    /// A write whose parameters are all texts. The rows it wrote.
    pub async fn run(&self, sql: &'static str, of: &[&str]) -> Result<u64, Failure> {
        let params: Vec<Param<'_>> = of.iter().map(|of| (of as _, Type::TEXT)).collect();
        let write = async |db: &Session<'_>| db.alone(db.client.execute_typed(sql, &params)).await;
        self.pooled.with(TICK_LIMIT, write).await
    }
}

/// A database that cannot be reached may answer later. One that the bindings do not fit
/// never does.
fn cause(error: &ConnectionError) -> Cause {
    match error {
        ConnectionError::ConnectionFailed => Cause::Connect,
        _ => Cause::Refused,
    }
}

/// Why a database let nobody in a moment ago, as `cause` tells the two apart.
pub async fn why_unreachable(url: &str) -> Cause {
    match connect(url).await {
        Ok(_) => Cause::Connect,
        Err(error) => cause(&error),
    }
}

type Param<'a> = (&'a (dyn ToSql + Sync), Type);

fn failure(error: tokio_postgres::Error) -> Failure {
    match error.code() {
        Some(state) => Failure {
            cause: Cause::Database,
            code: Some(state.code().into()),
        },
        None => Cause::Connect.into(),
    }
}

/// A connection, and how long the server may work on one statement of its present caller.
struct Session<'c> {
    client: &'c Client,
    limit: Duration,
}

/// Opens a transaction in which the server ends what takes longer than this. A pooler gives
/// the server connection to somebody else after it, so the limit must end with it.
fn begin(limit: Duration) -> String {
    let ms = limit.as_millis().max(1);
    format!(
        "BEGIN; SET LOCAL statement_timeout={ms}; SET LOCAL idle_in_transaction_session_timeout={ms}"
    )
}

impl Session<'_> {
    /// One statement in a transaction of its own. All three messages leave together, so this
    /// costs no more round trips than the statement alone.
    async fn alone<T>(
        &self,
        statement: impl Future<Output = Result<T, tokio_postgres::Error>>,
    ) -> Result<T, Failure> {
        self.after(begin(self.limit), statement).await
    }

    /// As `alone`, after a `BEGIN` of the caller's own.
    async fn after<T>(
        &self,
        begin: String,
        statement: impl Future<Output = Result<T, tokio_postgres::Error>>,
    ) -> Result<T, Failure> {
        // In this order: each sends its message when it is first polled.
        let (begun, done, ended) = tokio::join!(
            biased;
            self.client.batch_execute(&begin),
            statement,
            self.client.batch_execute("COMMIT"),
        );
        begun.map_err(failure)?;
        let done = done.map_err(failure)?;
        // After a statement that succeeded, PostgreSQL has no reason to answer ROLLBACK.
        ended.map_err(failure)?;
        Ok(done)
    }
}

async fn query(db: &Session<'_>, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, Failure> {
    db.alone(db.client.query_typed(sql, params)).await
}

fn cell<'r, T: FromSql<'r>>(row: &'r Row, i: usize) -> Result<T, Failure> {
    row.try_get(i).map_err(|_| Cause::Refused.into())
}

/// Whether a schema's name can be written into a statement as it is.
fn is_plain(schema: &str) -> bool {
    let is_plain = |b: u8| b == b'_' || b.is_ascii_lowercase() || b.is_ascii_digit();
    !schema.is_empty() && schema.bytes().all(is_plain)
}

/// What one read of a context found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextRows {
    /// The last position an append has taken. It can be ahead of what a pass may read,
    /// never behind.
    pub taken: i64,
    /// In the order asked.
    pub groups: Vec<Stored>,
}

/// One context's own tables.
pub struct Context<'a> {
    pub name: &'static str,
    pooled: Pooled<'a>,
    statement: String,
    events: String,
    restore: String,
    recent: String,
    advance: String,
}

impl<'a> Context<'a> {
    /// None when the schema cannot be written into a statement.
    pub fn new(name: &'static str, address: Address<'a>) -> Option<Self> {
        let schema = address.schema;
        is_plain(schema).then(|| Self {
            name,
            statement: rows_statement(schema),
            events: format!("\"{schema}\".event_store_events"),
            restore: RESTORE
                .replace("{applied}", APPLIED)
                .replace("INTO event_", &format!("INTO \"{schema}\".event_"))
                .replace("FROM event_", &format!("FROM \"{schema}\".event_")),
            recent: format!(
                "SELECT event_type, max(global_position) FROM \"{schema}\".event_store_events \
                 WHERE global_position > $1 AND global_position <= $2 GROUP BY event_type"
            ),
            advance: ADVANCE.replace("{schema}", &format!("\"{schema}\"")),
            pooled: Pooled::new(address),
        })
    }

    /// Everything stored of these groups, for the look at a whole context once a second.
    pub async fn tick(&self, groups: &[&Group]) -> Result<ContextRows, Failure> {
        self.rows(TICK_LIMIT, groups).await
    }

    /// The same of one group, before and after its pass.
    pub async fn stored(&self, group: &Group) -> Result<Stored, Failure> {
        let mut rows = self.rows(STEP_LIMIT, &[group]).await?;
        rows.groups.pop().ok_or_else(|| Cause::Refused.into())
    }

    async fn rows(&self, limit: Duration, groups: &[&Group]) -> Result<ContextRows, Failure> {
        let projections: Vec<&str> = groups.iter().map(|group| group.projection).collect();
        let checkpoints: Vec<&str> = groups
            .iter()
            .flat_map(|group| group.members.iter().map(|member| member.checkpoint))
            .collect();
        let rows = self
            .pooled
            .with(limit, async |db| {
                query(
                    db,
                    &self.statement,
                    &[
                        (&self.name, Type::TEXT),
                        (&projections, Type::TEXT_ARRAY),
                        (&checkpoints, Type::TEXT_ARRAY),
                    ],
                )
                .await
            })
            .await?;
        let cells = rows
            .iter()
            .map(|row| Ok((cell(row, 0)?, cell(row, 1)?, cell(row, 2)?)))
            .collect::<Result<Vec<_>, Failure>>()?;
        parsed(&cells, groups).ok_or_else(|| Cause::Refused.into())
    }

    /// Where the context's events end once every append under way has settled: what a pass
    /// may read up to. None when one of them takes longer than `patience`. Behind a pool of
    /// one that wait keeps every other client of the pool waiting, the API's too.
    pub async fn head(&self, patience: Duration) -> Result<Option<i64>, Failure> {
        let fenced = async |db: &Session<'_>| self.fenced(db, patience).await;
        self.pooled.with(patience + TICK_LIMIT, fenced).await
    }

    async fn fenced(&self, db: &Session<'_>, patience: Duration) -> Result<Option<i64>, Failure> {
        let patience = format!("{}ms", patience.as_millis());
        let params: [Param<'_>; 3] = [
            (&APPEND_FENCE, Type::TEXT),
            (&self.events, Type::TEXT),
            (&patience, Type::TEXT),
        ];
        let rows = match query(db, HEAD, &params).await {
            Err(failure) if failure.code.as_deref() == Some(LOCK_NOT_AVAILABLE) => return Ok(None),
            rows => rows?,
        };
        let row = rows.first().ok_or(Failure::from(Cause::Refused))?;
        let head: String = cell(row, 0)?;
        head.parse().map(Some).map_err(|_| Cause::Refused.into())
    }

    /// The types of the events after `after` and up to `through`, where every append under
    /// way must have settled.
    pub async fn recent(&self, after: i64, through: i64) -> Result<Recent, Failure> {
        if after < 0 || !(0..=FURTHEST).contains(&(through - after)) {
            return Err(Cause::Refused.into());
        }
        let positions: [Param<'_>; 2] = [(&after, Type::INT8), (&through, Type::INT8)];
        let rows = self
            .pooled
            .with(TICK_LIMIT, async |db| {
                query(db, &self.recent, &positions).await
            })
            .await?;
        let last = rows.iter().map(|row| Ok((cell(row, 0)?, cell(row, 1)?)));
        let last = last.collect::<Result<Vec<_>, Failure>>()?;
        Ok(Recent::new(after, through, last))
    }

    /// Moves every checkpoint of the group, with its marker, from where `before` has it to
    /// where `after` does, under this number of the group's lease. False, and nothing is
    /// written, unless the rows still are as `before` has them and the group is sound.
    pub async fn advance(
        &self,
        group: &Group,
        [before, after]: [&Stored; 2],
        owner: &str,
        token: i64,
    ) -> Result<bool, Failure> {
        let Standing::Serving { generation } = before.standing(group) else {
            return Ok(false);
        };
        let positions = |stored: &Stored| -> Option<Vec<i64>> {
            stored
                .members
                .iter()
                .map(|member| member.position)
                .collect()
        };
        let (Some(from), Some(to)) = (positions(before), positions(after)) else {
            return Ok(false);
        };
        let keys: Vec<&str> = group.members.iter().map(|m| m.checkpoint).collect();
        let revision = i32::try_from(group.revision).map_err(|_| Failure::from(Cause::Refused))?;
        let params: [Param<'_>; 10] = [
            (&keys, Type::TEXT_ARRAY),
            (&from, Type::INT8_ARRAY),
            (&to, Type::INT8_ARRAY),
            (&owner, Type::TEXT),
            (&token, Type::INT8),
            (&group.context, Type::TEXT),
            (&group.projection, Type::TEXT),
            (&revision, Type::INT4),
            (&generation, Type::INT8),
            (&ADVANCE_PATIENCE, Type::TEXT),
        ];
        let moved = self.pooled.with(STEP_LIMIT, async |db| {
            match query(db, &self.advance, &params).await {
                Err(failure) if failure.code.as_deref() == Some(LOCK_NOT_AVAILABLE) => Ok(0),
                rows => Ok(rows?.len()),
            }
        });
        Ok(moved.await? == keys.len())
    }

    /// Whether a question about this context's tables finds a row: what a job that is due
    /// every second waits for, with what it compares them with, if anything. It names no
    /// schema: the tables are found by the transaction's own search path.
    pub async fn finds(
        &self,
        question: &'static str,
        compared: Option<&str>,
    ) -> Result<bool, Failure> {
        let schema = self.pooled.address.schema;
        let compared: Vec<Param<'_>> = compared.iter().map(|one| (one as _, Type::TEXT)).collect();
        self.pooled
            .with(TICK_LIMIT, async |db| {
                let begin = begin(db.limit) + &format!("; SET LOCAL search_path=\"{schema}\"");
                let found = db.client.query_typed(question, &compared);
                Ok(!db.after(begin, found).await?.is_empty())
            })
            .await
    }

    /// Writes back the marker a crash truncated from a checkpoint still at 0.
    pub async fn restore_zero_marker(&self, checkpoint: &str) -> Result<(), Failure> {
        self.pooled
            .with(STEP_LIMIT, async |db| {
                query(db, &self.restore, &[(&checkpoint, Type::TEXT)])
                    .await
                    .map(drop)
            })
            .await
    }
}

/// A row's kind, whose it is, and its columns as text.
type Cells = (String, String, Vec<Option<String>>);

fn parsed(rows: &[Cells], groups: &[&Group]) -> Option<ContextRows> {
    let find = |kind: &str, name: &str| {
        let mut found = rows
            .iter()
            .filter(|(k, n, _)| k == kind && n == name)
            .map(|(.., cells)| cells.as_slice());
        // Two would mean two groups under one name.
        found.next().filter(|_| found.next().is_none())
    };
    let number = |cell: &Option<String>| match cell {
        None => Some(None),
        Some(text) => text.parse::<i64>().ok().map(Some),
    };
    let taken = match find("head", "")? {
        [taken] => number(taken)??,
        _ => return None,
    };
    let groups = groups
        .iter()
        .map(|group| {
            let [revision, state, active, rebuilding, target, started_at] =
                find("group", group.projection)?
            else {
                return None;
            };
            let members = group
                .members
                .iter()
                .map(|member| {
                    let [position, marker, owner, token, blocked, poison, emptied] =
                        find("member", member.checkpoint)?
                    else {
                        return None;
                    };
                    Some(StoredMember {
                        position: number(position)?,
                        marker: number(marker)?,
                        owner: owner.clone(),
                        token: number(token)?,
                        blocked: number(blocked)??,
                        poison: number(poison)??,
                        emptied: emptied.as_deref()?.parse().ok()?,
                    })
                })
                .collect::<Option<Vec<_>>>()?;
            Some(Stored {
                revision: number(revision)?,
                state: state.clone(),
                active: number(active)?,
                rebuilding: number(rebuilding)?,
                target_revision: number(target)?,
                started_at: started_at.clone(),
                members,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(ContextRows { taken, groups })
}

/// One read of a context: the idle check's (`native-projection-runner`), with what a
/// rebuild and a pass's receipt need besides. Every table is named with its schema, since
/// the session has no search path of its own.
fn rows_statement(schema: &str) -> String {
    let applied = APPLIED
        .replace("FROM event_", &format!("FROM \"{schema}\".event_"))
        .replace("$1", "named.checkpoint");
    format!(
        "SELECT 'head' AS kind, '' AS name, ARRAY[COALESCE(pg_sequence_last_value(pg_get_serial_sequence('\"{schema}\".event_store_events', 'global_position')::regclass), 0)::text] AS cells \
         UNION ALL \
         SELECT 'group', named.projection, ARRAY[revision.projection_revision::text, generation.state::text, generation.active_generation::text, generation.rebuilding_generation::text, generation.target_projection_revision::text, generation.started_at::text] \
         FROM unnest($2) AS named(projection) \
         LEFT JOIN \"{schema}\".event_projection_group_revisions AS revision ON revision.target_context_name = $1 AND revision.projection_name = named.projection \
         LEFT JOIN \"{schema}\".event_projection_group_generations AS generation ON generation.target_context_name = $1 AND generation.projection_name = named.projection \
         UNION ALL \
         SELECT 'member', named.checkpoint, ARRAY[checkpoint.last_global_position::text, recovery.last_global_position::text, checkpoint.lease_owner_id::text, checkpoint.lease_fencing_token::text, \
         (SELECT count(*) FROM \"{schema}\".event_projection_blocked_streams WHERE projection_key = named.checkpoint AND state IN ('blocked', 'retrying'))::text, \
         (SELECT count(*) FROM \"{schema}\".event_projection_poison_events WHERE projection_key = named.checkpoint AND state IN ('blocked', 'retrying'))::text, \
         (CASE WHEN COALESCE(checkpoint.last_global_position, 0) = 0 AND recovery.last_global_position IS NULL THEN {applied} ELSE false END)::text] \
         FROM unnest($3) AS named(checkpoint) \
         LEFT JOIN \"{schema}\".event_subscription_checkpoints AS checkpoint ON checkpoint.checkpoint_key = named.checkpoint \
         LEFT JOIN \"{schema}\".event_projection_recovery_markers AS recovery ON recovery.projection_kind = 'subscription' AND recovery.projection_key = named.checkpoint"
    )
}

const APPEND_FENCE: &str = "-8041932795057830931";
const LOCK_NOT_AVAILABLE: &str = "55P03";
/// The fence is held for the statement's own transaction alone, and so is the limit of the wait for it.
const HEAD: &str = "WITH patience AS MATERIALIZED (SELECT set_config('lock_timeout', $3, true)), append_fence AS MATERIALIZED (
       SELECT pg_advisory_xact_lock($1::bigint) FROM patience
     )
     SELECT COALESCE(
              pg_sequence_last_value(pg_get_serial_sequence($2, 'global_position')::regclass),
              0
            )::text AS head
     FROM append_fence";
/// Whether any event was applied: one entry of an index, where EXISTS can scan the ledger.
const APPLIED: &str = "(
      SELECT application.updated_at
      FROM event_subscription_applications AS application
      WHERE application.projection_key = $1 AND application.status = 'applied'
      ORDER BY application.updated_at
      LIMIT 1
    ) IS NOT NULL";
/// It only ever inserts, and never once the checkpoint has moved or an event was applied, so
/// a caller without the group's lease cannot vouch for rows a crash emptied.
const RESTORE: &str = "INSERT INTO event_projection_recovery_markers (
       projection_kind, projection_key, last_global_position, updated_at
     )
     WITH checkpoint AS MATERIALIZED (
       SELECT last_global_position
       FROM event_subscription_checkpoints
       WHERE checkpoint_key = $1
       FOR UPDATE
     )
     SELECT 'subscription', $1::text, 0, now()
     WHERE NOT EXISTS (SELECT 1 FROM checkpoint WHERE last_global_position > 0)
       AND NOT ({applied})
     ON CONFLICT (projection_kind, projection_key) DO NOTHING";

/// All of the group's checkpoints and their markers, or none. The generation is locked first,
/// then the checkpoints, then the markers, but the rows of several members in no set order, and
/// without the advisory lock that a save takes. The group's lease keeps other writers out, and
/// the wait for a row that one holds all the same ends by its limit.
const ADVANCE: &str = "WITH patience AS MATERIALIZED (
       SELECT set_config('lock_timeout', $10, true)
     ), wanted AS MATERIALIZED (
       SELECT named.* FROM patience, unnest($1, $2, $3) AS named(checkpoint, was, goes)
     ), serving AS MATERIALIZED (
       SELECT 1 FROM {schema}.event_projection_group_generations AS generation
       JOIN {schema}.event_projection_group_revisions AS revision USING (target_context_name, projection_name)
       WHERE generation.target_context_name = $6 AND generation.projection_name = $7
         AND generation.state = 'active' AND generation.active_generation = $9
         AND generation.rebuilding_generation IS NULL AND revision.projection_revision = $8
         AND EXISTS (SELECT 1 FROM wanted)
       FOR SHARE OF generation, revision
     ), found AS MATERIALIZED (
       SELECT checkpoint.checkpoint_key FROM {schema}.event_subscription_checkpoints AS checkpoint
       JOIN wanted ON wanted.checkpoint = checkpoint.checkpoint_key
       WHERE checkpoint.last_global_position = wanted.was
         AND (checkpoint.lease_fencing_token IS NULL OR checkpoint.lease_fencing_token <= $5)
         AND EXISTS (SELECT 1 FROM serving)
       FOR UPDATE OF checkpoint
     ), marked AS MATERIALIZED (
       SELECT marker.projection_key FROM {schema}.event_projection_recovery_markers AS marker
       JOIN wanted ON wanted.checkpoint = marker.projection_key
       WHERE marker.projection_kind = 'subscription' AND marker.last_global_position >= wanted.was
         AND (SELECT count(*) FROM found) = cardinality($1)
       FOR UPDATE OF marker
     ), sound AS MATERIALIZED (
       SELECT 1 WHERE (SELECT count(*) FROM marked) = cardinality($1)
         AND NOT EXISTS (SELECT 1 FROM wanted WHERE goes < was)
         AND NOT EXISTS (SELECT 1 FROM {schema}.event_projection_blocked_streams WHERE projection_key = ANY($1) AND state IN ('blocked', 'retrying'))
         AND NOT EXISTS (SELECT 1 FROM {schema}.event_projection_poison_events WHERE projection_key = ANY($1) AND state IN ('blocked', 'retrying'))
     ), moved AS (
       UPDATE {schema}.event_subscription_checkpoints AS checkpoint
       SET last_global_position = wanted.goes, lease_owner_id = $4, lease_fencing_token = $5, updated_at = now()
       FROM wanted, sound WHERE checkpoint.checkpoint_key = wanted.checkpoint
       RETURNING checkpoint.checkpoint_key, checkpoint.last_global_position
     )
     UPDATE {schema}.event_projection_recovery_markers AS marker
     SET last_global_position = GREATEST(marker.last_global_position, moved.last_global_position), updated_at = now()
     FROM moved WHERE marker.projection_kind = 'subscription' AND marker.projection_key = moved.checkpoint_key
     RETURNING marker.projection_key";

const PUBLISH: &str = "WITH current_fence AS (
         SELECT fencing_token FROM platform_control_lease_fencing_tokens
         WHERE lease_name = 'projection-group:' || $1 AND fencing_token = $3::bigint
         FOR UPDATE
       ), recorded AS (
         INSERT INTO platform_runner_statuses
           (runner_name, runner_kind, owner_id, fencing_token, state, last_processed, last_error, last_ran_at, updated_at)
         SELECT $1, 'projection-group', $2, fencing_token, $4, $5, $6, now(), now() FROM current_fence
         ON CONFLICT (runner_name) DO UPDATE SET
           runner_kind=EXCLUDED.runner_kind, owner_id=EXCLUDED.owner_id, fencing_token=EXCLUDED.fencing_token,
           state=EXCLUDED.state, last_processed=EXCLUDED.last_processed, last_error=EXCLUDED.last_error,
           last_ran_at=now(), updated_at=now()
         WHERE platform_runner_statuses.fencing_token IS NULL
            OR platform_runner_statuses.fencing_token < EXCLUDED.fencing_token
         RETURNING fencing_token
       )
       INSERT INTO platform_projection_status_snapshots
         (projection_key, target_context_name, projection_name, runner_name, owner_id, fencing_token, status, updated_at)
       SELECT $1, $7, $8, $1, $2, fencing_token, $9::jsonb, now() FROM recorded
       ON CONFLICT (projection_key) DO UPDATE SET
         owner_id=EXCLUDED.owner_id, fencing_token=EXCLUDED.fencing_token, status=EXCLUDED.status, updated_at=now()
       WHERE platform_projection_status_snapshots.fencing_token IS NULL
          OR platform_projection_status_snapshots.fencing_token < EXCLUDED.fencing_token
       RETURNING fencing_token";
const LEASE_HELD: &str = "SELECT 1 FROM platform_control_leases
       WHERE lease_name = 'projection-group:' || $1 AND expires_at > now()";
const HELD_BY_OTHER: &str = "SELECT sum(fencing_token)::bigint FROM platform_control_leases
       WHERE lease_name IN ($1, $2) AND owner_id <> $3 AND expires_at > now()";
/// Which jobs are due and free, the latest first. One without a row has never run.
const DUE: &str = "SELECT listed.name
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS listed (name, lease_name, place)
       LEFT JOIN platform_scheduled_runners AS scheduled ON scheduled.runner_name = listed.name
       WHERE (scheduled.next_run_at IS NULL OR scheduled.next_run_at <= now())
         AND NOT EXISTS (
           SELECT 1 FROM platform_control_leases AS held
           WHERE held.lease_name = listed.lease_name AND held.owner_id <> $3 AND held.expires_at > now()
         )
       ORDER BY scheduled.next_run_at NULLS FIRST, listed.place";
/// How late the worker's timed jobs are, the latest first. The others may begin no run while they
/// have no work.
const LATE: &str = "SELECT runner_name AS name, EXTRACT(EPOCH FROM now() - next_run_at)::double precision AS seconds
       FROM platform_scheduled_runners
       WHERE runner_name = ANY($1::text[]) AND interval_ms >= 60000 AND next_run_at <= now()
       ORDER BY next_run_at, runner_name";
const CLEAR_READINESS: &str = "DELETE FROM platform_projection_checkpoint_readiness
        WHERE checkpoint_key = ANY($1::text[])";

/// What came of moving a group's checkpoints without a pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Advance {
    Moved {
        token: i64,
    },
    /// Another worker has the group.
    Contended,
    /// The rows are no longer as they were, and none was written.
    Refused,
}

/// Who passed, under which lease number, and what it left.
pub struct Receipt<'a> {
    pub group: &'a Group,
    pub owner: &'a str,
    pub token: i64,
    pub processed: u64,
    pub stored: &'a Stored,
    pub status: &'a Value,
}

/// The control plane's leases, status rows and readiness.
pub struct Control<'a> {
    pooled: Pooled<'a>,
}

impl<'a> Control<'a> {
    pub fn new(address: Address<'a>) -> Self {
        Self {
            pooled: Pooled::new(address),
        }
    }

    /// Publishes a confirmed pass; false when its lease number is no longer the newest.
    pub async fn publish(&self, receipt: &Receipt<'_>) -> Result<bool, Failure> {
        let runner = receipt.group.runner_name();
        let status = receipt.status.to_string();
        let (state, error) = runner_state(receipt.stored, receipt.processed);
        let processed = i32::try_from(receipt.processed).unwrap_or(i32::MAX);
        self.any(
            PUBLISH,
            &[
                (&runner, Type::TEXT),
                (&receipt.owner, Type::TEXT),
                (&receipt.token, Type::INT8),
                (&state, Type::TEXT),
                (&processed, Type::INT4),
                (&error, Type::TEXT),
                (&receipt.group.context, Type::TEXT),
                (&receipt.group.projection, Type::TEXT),
                (&status, Type::TEXT),
            ],
        )
        .await
    }

    /// The status of a rebuild that only a blocked stream holds open. No pass publishes it,
    /// so this does, under the group's own lease; a held one leaves it as it is.
    pub async fn publish_held_open(
        &self,
        group: &Group,
        owner: &str,
        stored: &Stored,
        status: &Value,
    ) -> Result<(), Failure> {
        let name = format!("projection-group:{}", group.runner_name());
        let lease = self
            .take(&name, owner, BLOCKED_LEASE_MS, "native-blocked-rebuild")
            .await?;
        let Some(lease) = lease else {
            return Ok(());
        };
        let published = self
            .publish(&Receipt {
                group,
                owner,
                token: lease.receipt().fencing_token,
                processed: 0,
                stored,
                status,
            })
            .await;
        self.release(lease).await?;
        published.map(drop)
    }

    /// Moves the group's checkpoints under its own lease and publishes that as a pass does.
    pub async fn advance(
        &self,
        context: &Context<'_>,
        group: &Group,
        owner: &str,
        rows: [&Stored; 2],
        status: &Value,
    ) -> Result<Advance, Failure> {
        let name = format!("projection-group:{}", group.runner_name());
        let taken = self
            .take(&name, owner, ADVANCE_LEASE_MS, "native-unhandled-events")
            .await?;
        let Some(lease) = taken else {
            return Ok(Advance::Contended);
        };
        let token = lease.receipt().fencing_token;
        let advanced = async {
            if !context.advance(group, rows, owner, token).await? {
                return Ok(Advance::Refused);
            }
            let receipt = Receipt {
                group,
                owner,
                token,
                processed: 0,
                stored: rows[1],
                status,
            };
            // The rows have moved all the same, and the group's next status says so.
            match self.publish(&receipt).await? {
                true => Ok(Advance::Moved { token }),
                false => Err(Cause::Refused.into()),
            }
        }
        .await;
        // One that cannot be given back is free once it expires.
        let _ = self.release(lease).await;
        advanced
    }

    /// Whether any unexpired owner holds the group's lease.
    pub async fn lease_held(&self, group: &Group) -> Result<bool, Failure> {
        let runner = group.runner_name();
        self.any(LEASE_HELD, &[(&runner, Type::TEXT)]).await
    }

    /// Records that the member has reached this position and frees who waits for it.
    pub async fn record_ready(
        &self,
        group: &Group,
        member: usize,
        position: i64,
    ) -> Result<(), Failure> {
        let member = &group.members[member];
        let checkpoint = PollCheckpoint {
            key: member.checkpoint,
            source: member.source,
            target: group.context,
            projection: group.projection,
            position,
        };
        self.pooled
            .with(STEP_LIMIT, async |db| {
                let mut transaction = Transaction { db, open: false };
                record_poll_checkpoint_ready(&mut transaction, checkpoint, now_ms, || true)
                    .await
                    .map(drop)
                    .map_err(|error| match error.cause {
                        At::Begin(e) | At::Upsert(e) | At::Notify(e) | At::CommitUnconfirmed(e) => {
                            e
                        }
                        _ => Cause::Refused.into(),
                    })
            })
            .await
    }

    /// The rows start over, so nothing recorded of them holds any more.
    pub async fn clear_ready(&self, group: &Group) -> Result<(), Failure> {
        let keys: Vec<&str> = group.members.iter().map(|m| m.checkpoint).collect();
        self.any(CLEAR_READINESS, &[(&keys, Type::TEXT_ARRAY)])
            .await
            .map(drop)
    }

    /// The jobs, each with the lease its runner holds, that are due and that nobody else
    /// has: their places in `jobs`, the latest one first. It shares the connection by which
    /// the admission is renewed, so it takes no longer than the look at a context.
    pub async fn due(&self, owner: &str, jobs: &[(&str, &str)]) -> Result<Vec<usize>, Failure> {
        let (names, leases): (Vec<&str>, Vec<&str>) = jobs.iter().copied().unzip();
        let rows = self
            .pooled
            .with(TICK_LIMIT, async |db| {
                let params: [Param<'_>; 3] = [
                    (&names, Type::TEXT_ARRAY),
                    (&leases, Type::TEXT_ARRAY),
                    (&owner, Type::TEXT),
                ];
                query(db, DUE, &params).await
            })
            .await?;
        rows.iter()
            .map(|row| {
                let due: &str = cell(row, 0)?;
                let place = names.iter().position(|name| *name == due);
                place.ok_or_else(|| Cause::Refused.into())
            })
            .collect()
    }

    /// Which of these jobs should have begun a run already, and since how many seconds, the latest
    /// first.
    pub async fn late(&self, jobs: &[&str]) -> Result<Vec<(String, f64)>, Failure> {
        let rows = self
            .pooled
            .with(TICK_LIMIT, async |db| {
                query(db, LATE, &[(&jobs, Type::TEXT_ARRAY)]).await
            })
            .await?;
        rows.iter()
            .map(|row| Ok((cell(row, 0)?, cell(row, 1)?)))
            .collect()
    }

    /// Writes a runner's status, as `WorkerRunnerStatus` gives it. The rows it wrote.
    pub async fn record_status(
        &self,
        sql: &'static str,
        status: RunnerStatusBindings<'_>,
    ) -> Result<u64, Failure> {
        let params: [Param<'_>; 7] = [
            (&status.runner_name, Type::TEXT),
            (&status.runner_kind, Type::TEXT),
            (&status.owner_id, Type::TEXT),
            (&status.fencing_token, Type::INT8),
            (&status.state, Type::TEXT),
            (&status.last_processed, Type::INT4),
            (&status.last_error, Type::TEXT),
        ];
        self.pooled
            .with(TICK_LIMIT, async |db| {
                db.alone(db.client.execute_typed(sql, &params)).await
            })
            .await
    }

    /// Whether the statement returned a row.
    async fn any(&self, sql: &str, params: &[Param<'_>]) -> Result<bool, Failure> {
        self.pooled
            .with(STEP_LIMIT, async |db| {
                Ok(!query(db, sql, params).await?.is_empty())
            })
            .await
    }

    async fn take(
        &self,
        name: &str,
        owner: &str,
        ttl_ms: u64,
        origin: &str,
    ) -> Result<Option<WorkerLease>, Failure> {
        let request = WorkerLeaseRequest {
            lease_name: name,
            owner_id: owner,
            ttl_ms,
            metadata: Some(Map::from_iter([("origin".into(), origin.into())])),
        };
        WorkerLease::acquire(request, async |sql, [name, owner, ttl], metadata| {
            let metadata = metadata.to_string();
            self.pooled
                .with(STEP_LIMIT, async |db| {
                    let rows = query(
                        db,
                        sql,
                        &[
                            (&name, Type::TEXT),
                            (&owner, Type::TEXT),
                            (&ttl, Type::TEXT),
                            (&metadata, Type::TEXT),
                        ],
                    )
                    .await?;
                    let Some(row) = rows.first() else {
                        return Ok(None);
                    };
                    Ok(Some(WorkerLeaseRow {
                        lease_name: cell(row, 0)?,
                        owner_id: cell(row, 1)?,
                        fencing_token: cell(row, 2)?,
                        // Only the database decides whether it has expired.
                        expires_at_ms: 0,
                    }))
                })
                .await
        })
        .await
        .map_err(|error| match error {
            WorkerLeaseAcquireError::Transport(failure) => failure,
            WorkerLeaseAcquireError::InvalidReceipt => Cause::Refused.into(),
        })
    }
}

/// The leases of the host's own jobs, which `run_worker_lease_session` takes and renews. Many
/// may be renewed at once beside the admission's, so a renewal has the shorter limit. The
/// trait is not imported: its methods are named as those of `Leases`.
impl chase_sets_platform_runtime::WorkerLeaseStore for Control<'_> {
    type Error = Failure;

    async fn acquire(
        &self,
        statement: &'static str,
        [name, owner, ttl]: [&str; 3],
        metadata: &Value,
    ) -> Result<Option<WorkerLeaseRow>, Failure> {
        let metadata = metadata.to_string();
        let params: [Param<'_>; 4] = [
            (&name, Type::TEXT),
            (&owner, Type::TEXT),
            (&ttl, Type::TEXT),
            (&metadata, Type::TEXT),
        ];
        self.pooled
            .with(STEP_LIMIT, async |db| {
                let rows = query(db, statement, &params).await?;
                let row = rows.first().map(|row| {
                    Ok(WorkerLeaseRow {
                        lease_name: cell(row, 0)?,
                        owner_id: cell(row, 1)?,
                        fencing_token: cell(row, 2)?,
                        // Only the database decides whether it has expired.
                        expires_at_ms: 0,
                    })
                });
                row.transpose()
            })
            .await
    }

    async fn renew(
        &self,
        statement: &'static str,
        [name, owner]: [&str; 2],
        fence: i64,
        ttl: &str,
    ) -> Result<u64, Failure> {
        let params: [Param<'_>; 4] = [
            (&name, Type::TEXT),
            (&owner, Type::TEXT),
            (&fence, Type::INT8),
            (&ttl, Type::TEXT),
        ];
        self.pooled
            .with(TICK_LIMIT, async |db| {
                db.alone(db.client.execute_typed(statement, &params)).await
            })
            .await
    }

    async fn release(
        &self,
        statement: &'static str,
        [name, owner]: [&str; 2],
        fence: i64,
    ) -> Result<(), Failure> {
        let params: [Param<'_>; 3] = [
            (&name, Type::TEXT),
            (&owner, Type::TEXT),
            (&fence, Type::INT8),
        ];
        self.any(statement, &params).await.map(drop)
    }
}

impl Leases for Control<'_> {
    type Held = WorkerLease;
    type Error = Failure;

    async fn acquire(
        &self,
        name: &str,
        owner: &str,
        ttl_ms: u64,
    ) -> Result<Option<WorkerLease>, Failure> {
        self.take(name, owner, ttl_ms, "native-host").await
    }

    async fn renew(&self, held: &WorkerLease, ttl_ms: u64) -> Result<bool, Failure> {
        held.renew(ttl_ms, async |sql, [name, owner], token, ttl| {
            self.pooled
                .with(STEP_LIMIT, async |db| {
                    let params: [Param<'_>; 4] = [
                        (&name, Type::TEXT),
                        (&owner, Type::TEXT),
                        (&token, Type::INT8),
                        (&ttl, Type::TEXT),
                    ];
                    db.alone(db.client.execute_typed(sql, &params)).await
                })
                .await
        })
        .await
    }

    async fn release(&self, held: WorkerLease) -> Result<(), Failure> {
        held.release(async |sql, [name, owner], token| {
            self.any(
                sql,
                &[
                    (&name, Type::TEXT),
                    (&owner, Type::TEXT),
                    (&token, Type::INT8),
                ],
            )
            .await
            .map(drop)
        })
        .await
    }

    async fn held_by_other(
        &self,
        [first, second]: [&str; 2],
        owner: &str,
    ) -> Result<Option<i64>, Failure> {
        let params: [Param<'_>; 3] = [
            (&first, Type::TEXT),
            (&second, Type::TEXT),
            (&owner, Type::TEXT),
        ];
        self.pooled
            .with(STEP_LIMIT, async |db| {
                let rows = query(db, HELD_BY_OTHER, &params).await?;
                rows.first().map_or(Ok(None), |row| cell(row, 0))
            })
            .await
    }
}

/// Every database a schedule uses.
pub struct Databases<'a> {
    pub contexts: Vec<Context<'a>>,
    pub control: &'a Control<'a>,
    /// Who publishes the status of a rebuild that a blocked stream holds open.
    pub owner: &'a str,
}

impl Databases<'_> {
    fn of(&self, name: &str) -> Result<&Context<'_>, Failure> {
        let found = self.contexts.iter().find(|context| context.name == name);
        found.ok_or_else(|| Cause::Refused.into())
    }

    /// Whether the question finds a row in this context.
    pub async fn finds(
        &self,
        context: &str,
        question: &'static str,
        compared: Option<&str>,
    ) -> Result<bool, Failure> {
        self.of(context)?.finds(question, compared).await
    }
}

impl Store for Databases<'_> {
    async fn tick(&self, context: &str, groups: &[&Group]) -> Result<ContextRows, Failure> {
        self.of(context)?.tick(groups).await
    }

    async fn stored(&self, group: &Group) -> Result<Stored, Failure> {
        self.of(group.context)?.stored(group).await
    }

    async fn head(&self, source: &str, patience: Duration) -> Result<Option<i64>, Failure> {
        self.of(source)?.head(patience).await
    }

    async fn restore_zero_marker(&self, group: &Group, member: usize) -> Result<(), Failure> {
        let context = self.of(group.context)?;
        context
            .restore_zero_marker(group.members[member].checkpoint)
            .await
    }

    async fn lease_held(&self, group: &Group) -> Result<bool, Failure> {
        self.control.lease_held(group).await
    }

    async fn publish(&self, receipt: &Receipt<'_>) -> Result<bool, Failure> {
        self.control.publish(receipt).await
    }

    async fn publish_held_open(
        &self,
        group: &Group,
        stored: &Stored,
        status: &Value,
    ) -> Result<(), Failure> {
        self.control
            .publish_held_open(group, self.owner, stored, status)
            .await
    }

    async fn record_ready(
        &self,
        group: &Group,
        member: usize,
        position: i64,
    ) -> Result<(), Failure> {
        self.control.record_ready(group, member, position).await
    }

    async fn clear_ready(&self, group: &Group) -> Result<(), Failure> {
        self.control.clear_ready(group).await
    }

    async fn recent(&self, source: &str, after: i64, through: i64) -> Result<Recent, Failure> {
        self.of(source)?.recent(after, through).await
    }

    async fn advance(
        &self,
        group: &Group,
        before: &Stored,
        after: &Stored,
        status: &Value,
    ) -> Result<Advance, Failure> {
        let (context, rows) = (self.of(group.context)?, [before, after]);
        let owner = self.owner;
        self.control
            .advance(context, group, owner, rows, status)
            .await
    }
}

fn now_ms() -> i64 {
    i64::try_from(OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000).unwrap_or(i64::MAX)
}

/// One readiness write. Any failure costs the connection, and with it the transaction.
struct Transaction<'c> {
    db: &'c Session<'c>,
    open: bool,
}

impl Transaction<'_> {
    async fn run(
        &self,
        sql: &str,
        bindings: &[CheckpointReadyBinding<'_>],
    ) -> Result<Vec<Row>, Failure> {
        let times: Vec<Option<String>> = bindings
            .iter()
            .map(|binding| match binding {
                CheckpointReadyBinding::Timestamp(at) => Some(crate::status::iso(*at)),
                _ => None,
            })
            .collect();
        let null: &Option<&str> = &None;
        let params: Vec<Param<'_>> = bindings
            .iter()
            .zip(&times)
            .map(|(binding, time)| -> Param<'_> {
                match binding {
                    CheckpointReadyBinding::Text(text) | CheckpointReadyBinding::Json(text) => {
                        (text, Type::TEXT)
                    }
                    CheckpointReadyBinding::NullText => (null, Type::TEXT),
                    CheckpointReadyBinding::Position(position) => (position, Type::INT8),
                    CheckpointReadyBinding::Version(version) => (version, Type::INT4),
                    CheckpointReadyBinding::Timestamp(_) => (time, Type::TEXT),
                }
            })
            .collect();
        let ran = self.db.client.query_typed(sql, &params).await;
        ran.map_err(failure)
    }

    async fn end(&mut self, sql: &str) -> Result<(), Failure> {
        let ended = self.db.client.batch_execute(sql).await;
        ended.map_err(failure)?;
        self.open = false;
        Ok(())
    }
}

impl CheckpointReadyTransaction for Transaction<'_> {
    type Error = Failure;

    fn checkpoint_ready_drained(&self) -> bool {
        !self.open
    }

    async fn begin(&mut self) -> Result<(), Failure> {
        self.open = true;
        let begun = self.db.client.batch_execute(&begin(self.db.limit)).await;
        begun.map_err(failure)
    }

    async fn upsert(
        &mut self,
        statement: &'static str,
        bindings: [CheckpointReadyBinding<'_>; 12],
    ) -> Result<Vec<CheckpointReadyRow>, Failure> {
        self.run(statement, &bindings)
            .await?
            .iter()
            .map(|row| {
                Ok(CheckpointReadyRow {
                    key: cell(row, 0)?,
                    source: cell(row, 1)?,
                    target: cell(row, 2)?,
                    projection: cell(row, 3)?,
                    position: cell(row, 4)?,
                    cursor: cell(row, 5)?,
                    correlation_id: cell(row, 8)?,
                })
            })
            .collect()
    }

    async fn execute(
        &mut self,
        statement: &'static str,
        bindings: &[CheckpointReadyBinding<'_>],
    ) -> Result<(), Failure> {
        self.run(statement, bindings).await.map(drop)
    }

    /// Every statement before it succeeded, so PostgreSQL has no reason to answer ROLLBACK.
    async fn commit(&mut self) -> Result<(), Failure> {
        self.end("COMMIT").await
    }

    async fn rollback(&mut self) -> Result<(), Failure> {
        self.end("ROLLBACK").await
    }
}

#[cfg(test)]
#[path = "postgres_tests.rs"]
mod tests;
