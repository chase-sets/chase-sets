use std::future::Future;

use serde_json::Value;
use time::{OffsetDateTime, UtcOffset};

use crate::durable_job_snapshot::DurableJobStatus;
use crate::{DurableJobClaim, DurableJobClaimStore};

#[path = "durable_job_acquire.rs"]
mod acquire;
pub use acquire::{
    DURABLE_JOB_EXHAUSTED_REASON, DurableJobAcquireBindings, DurableJobAcquirePolicy,
    DurableJobAcquireRequest, DurableJobAcquireTransaction,
};

#[path = "durable_job_lane.rs"]
mod lane;
pub use lane::{DURABLE_JOB_HANDOFF_DELAY_MS, DurableJobLaneStatements};

#[path = "durable_job_read.rs"]
mod read;
pub use read::{
    DurableJobActiveSnapshot, DurableJobPostgresReader, DurableJobReadBindings,
    DurableJobReadConnection, DurableJobReadScope, DurableJobScopedRead, durable_job_by_id_select,
};

#[path = "durable_job_work_units.rs"]
mod work_units;
pub use work_units::DurableJobWorkUnitStatements;

const CLAIM_FENCE: &str =
    "WHERE job_id = $1 AND claim_owner_id = $2 AND status = 'running' AND claimed_until > now()";
const COLUMNS: &str = "job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at";
const NOTIFY_STATUS: &str = "SELECT pg_notify($1, $2)";
const NOTIFY_MAX_BYTES: usize = 4 * 1024;
/// The sources an event's wake names: the store that wrote the event.
pub const DURABLE_JOB_STORE_SOURCE: &str = "durable-job-store";
pub const DURABLE_JOB_WORK_UNITS_SOURCE: &str = "durable-job-work-units";

fn qualified_job_columns() -> String {
    COLUMNS
        .split(", ")
        .map(|column| format!("job.{column}"))
        .collect::<Vec<_>>()
        .join(", ")
}

#[derive(Debug, Eq, PartialEq)]
pub enum InvalidDurableJobIdentifier {
    JobsTable,
    EventsTable,
    NotifyChannel,
    WorkUnitsTable,
}

/// Construct once from the bounded context's own registered table and channel
/// declarations, never from a job payload or request.
pub struct DurableJobClaimStatements {
    enqueue: String,
    renew: String,
    update: String,
    complete: String,
    fail: String,
    release: String,
    cancel: String,
    requeue: String,
    append: String,
    notify_channel: String,
    acquire: acquire::Statements,
}

impl DurableJobClaimStatements {
    pub fn new(
        jobs: &str,
        events: &str,
        notify_channel: &str,
    ) -> Result<Self, InvalidDurableJobIdentifier> {
        use InvalidDurableJobIdentifier::*;
        for (value, error) in [
            (jobs, JobsTable),
            (events, EventsTable),
            (notify_channel, NotifyChannel),
        ] {
            if !is_identifier(value) {
                return Err(error);
            }
        }
        let alias_columns = qualified_job_columns();
        Ok(Self {
            enqueue: format!(
                "INSERT INTO {jobs} (
                   job_id, job_kind, status, payload, progress, event_context, created_at, updated_at
                 ) VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now())
                 RETURNING {COLUMNS}"
            ),
            renew: format!(
                "UPDATE {jobs}
                 SET claimed_until = now() + ($3::text || ' milliseconds')::interval, updated_at = now()
                 {CLAIM_FENCE}"
            ),
            update: format!(
                "UPDATE {jobs}
                 SET progress = $3::jsonb, result = COALESCE($4::jsonb, result),
                     claimed_until = now() + ($5::text || ' milliseconds')::interval, updated_at = now()
                 {CLAIM_FENCE}
                 RETURNING {COLUMNS}"
            ),
            complete: format!(
                "UPDATE {jobs}
                 SET status = 'completed', progress = $3::jsonb, result = $4::jsonb,
                     error_message = NULL, claimed_until = NULL, completed_at = now(), updated_at = now()
                 {CLAIM_FENCE}
                 RETURNING {COLUMNS}"
            ),
            fail: format!(
                "UPDATE {jobs}
                 SET status = 'failed', progress = $3::jsonb, error_message = $4,
                     claim_owner_id = NULL, claimed_until = NULL, completed_at = now(), updated_at = now()
                 {CLAIM_FENCE}
                 RETURNING {COLUMNS}"
            ),
            release: format!(
                "UPDATE {jobs} AS job
                 SET status = 'queued', progress = $3::jsonb, result = COALESCE($4::jsonb, result),
                     claim_owner_id = NULL, claimed_until = NULL,
                     next_eligible_at = now()
                       + (LEAST($6::numeric,
                           $5::numeric * power(2::numeric, LEAST(GREATEST(job.attempt_count - 1, 0), 10))
                         )::integer::text || ' milliseconds')::interval,
                     updated_at = now()
                 {CLAIM_FENCE}
                 RETURNING {alias_columns}"
            ),
            cancel: format!(
                "UPDATE {jobs}
                 SET status = 'failed', progress = $2::jsonb, error_message = $3,
                     claim_owner_id = NULL, claimed_until = NULL,
                     completed_at = now(), updated_at = now()
                 WHERE job_id = $1 AND status = ANY($4::text[])
                 RETURNING {COLUMNS}"
            ),
            requeue: format!(
                "UPDATE {jobs}
                 SET status = 'queued', progress = $2::jsonb,
                     result = COALESCE($3::jsonb, result), error_message = $4,
                     claim_owner_id = NULL, claimed_until = NULL, attempt_count = 0,
                     next_eligible_at = now(), completed_at = NULL, updated_at = now()
                 WHERE job_id = $1
                   AND status = ANY($5::text[])
                   AND ($6::boolean = false OR claimed_until IS NULL OR claimed_until <= now())
                 RETURNING {COLUMNS}"
            ),
            append: format!(
                "INSERT INTO {events} (job_id, sequence, event_name, snapshot, created_at)
                 SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now()
                 FROM {events} WHERE job_id = $1 RETURNING sequence"
            ),
            notify_channel: notify_channel.to_owned(),
            acquire: acquire::Statements::new(jobs),
        })
    }
}

fn is_identifier(value: &str) -> bool {
    value.len() <= 63
        && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

/// The owning context supplies this capability; the store opens no connection
/// and cannot select a database. A transaction keeps the same connection
/// through update, append, notify and commit, including on failure. A dropped
/// future must not let a later call reuse an undrained transaction.
pub trait DurableJobProgressTransaction {
    type Row;
    type Error;

    fn drained(&self) -> bool;

    /// Bind job ID, owner ID, TTL as decimal text and execute in autocommit.
    fn renew_autocommit(
        &mut self,
        sql: &str,
        claim: DurableJobClaim<'_>,
    ) -> impl Future<Output = Result<u64, Self::Error>>;

    fn begin(&mut self) -> impl Future<Output = Result<(), Self::Error>>;

    /// Bind job ID, owner ID, progress, result, TTL as decimal text.
    /// `None` is SQL NULL; `Some(Value::Null)` is the JSON literal null.
    fn update(
        &mut self,
        sql: &str,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        result: Option<&Value>,
    ) -> impl Future<Output = Result<Option<(String, Self::Row)>, Self::Error>>;

    fn append_status(
        &mut self,
        sql: &str,
        job_id: &str,
        snapshot: &Value,
    ) -> impl Future<Output = Result<Option<i32>, Self::Error>>;

    /// Bind the channel and already serialized work-signal envelope in that
    /// order and execute the fixed statement on the same transaction.
    fn notify_status(
        &mut self,
        sql: &'static str,
        channel: &str,
        payload: &str,
    ) -> impl Future<Output = Result<(), Self::Error>>;

    /// Success requires an acknowledged commit, not a PostgreSQL ROLLBACK tag.
    fn commit(&mut self) -> impl Future<Output = Result<(), Self::Error>>;

    fn rollback(&mut self) -> impl Future<Output = Result<(), Self::Error>>;
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DurableJobTerminalOutcome<'a> {
    Completed(&'a Value),
    Failed(&'a str),
}

pub struct DurableJobEnqueueRequest<'a> {
    pub job_id: &'a str,
    pub job_kind: &'a str,
    pub payload: &'a Value,
    pub progress: &'a Value,
    /// Event context supplied by the owning caller. Omitted or JSON null means SQL NULL.
    pub event_context: Option<&'a Value>,
}

pub trait DurableJobEnqueueTransaction: DurableJobProgressTransaction {
    /// Bind job ID, kind, payload, progress and context on the open
    /// transaction. The optional context has already been normalized.
    fn insert_job(
        &mut self,
        sql: &str,
        bindings: DurableJobEnqueueRequest<'_>,
    ) -> impl Future<Output = Result<Option<(String, Self::Row)>, Self::Error>>;
}

pub trait DurableJobTerminalTransaction: DurableJobProgressTransaction {
    /// Bind job ID, owner ID, progress and either a JSON result or text error.
    /// This uses the open progress transaction and does not extend the claim.
    fn finalize(
        &mut self,
        sql: &str,
        job_id: &str,
        owner_id: &str,
        progress: &Value,
        outcome: DurableJobTerminalOutcome<'_>,
    ) -> impl Future<Output = Result<Option<(String, Self::Row)>, Self::Error>>;
}

pub struct DurableJobReleaseBindings<'a> {
    pub job_id: &'a str,
    pub owner_id: &'a str,
    pub progress: &'a Value,
    pub result: Option<&'a Value>,
    pub backoff_base_ms: i32,
    pub backoff_max_ms: i32,
}

pub trait DurableJobReleaseTransaction: DurableJobProgressTransaction {
    /// Bind job, owner, progress, result, retry base and retry cap on the open
    /// transaction. SQL NULL leaves the result; a JSON null replaces it.
    fn release_claim(
        &mut self,
        sql: &str,
        bindings: DurableJobReleaseBindings<'_>,
    ) -> impl Future<Output = Result<Option<(String, Self::Row)>, Self::Error>>;
}

pub trait DurableJobCancelTransaction: DurableJobProgressTransaction {
    /// Bind job ID, progress, error and allowed statuses on the open transaction.
    fn cancel_job(
        &mut self,
        sql: &str,
        job_id: &str,
        progress: &Value,
        error_message: &str,
        allowed_statuses: &[&str],
    ) -> impl Future<Output = Result<Option<(String, Self::Row)>, Self::Error>>;
}

#[derive(Clone, Copy)]
pub struct DurableJobRequeueRequest<'a> {
    pub job_id: &'a str,
    pub progress: &'a Value,
    /// Omit to keep the stored result; explicit null replaces it.
    pub result: Option<Option<&'a Value>>,
    pub error_message: Option<&'a str>,
    pub allowed_statuses: &'a [DurableJobStatus],
    pub require_expired_claim: bool,
}

pub struct DurableJobRequeueBindings<'a> {
    pub job_id: &'a str,
    pub progress: &'a Value,
    pub result: Option<&'a Value>,
    pub error_message: Option<&'a str>,
    pub allowed_statuses: &'a [&'a str],
    pub require_expired_claim: bool,
}

pub trait DurableJobRequeueTransaction: DurableJobProgressTransaction {
    /// Bind the fields in order on the open transaction. Missing result or
    /// error bindings are SQL NULL, not JSON null or an empty string.
    fn requeue_job(
        &mut self,
        sql: &str,
        bindings: DurableJobRequeueBindings<'_>,
    ) -> impl Future<Output = Result<Option<(String, Self::Row)>, Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum DurableJobPostgresFailure<E> {
    DrainUnconfirmed,
    Renew(E),
    UnexpectedRenewRows(u64),
    Begin(E),
    Enqueue(E),
    MissingEnqueuedJob,
    Update(E),
    Finalize(E),
    Release(E),
    Cancel(E),
    Requeue(E),
    Exhaust(E),
    UnexpectedExhaustedCount(usize),
    ExhaustedHook(E),
    Acquire(E),
    UnexpectedJob,
    Append(E),
    InvalidSequence,
    NoticeTimeOutOfRange,
    NoticeTooLarge,
    Notify(E),
    CommitUnconfirmed(E),
}

#[derive(Debug, Eq, PartialEq)]
pub struct DurableJobWriteError<E> {
    pub cause: DurableJobPostgresFailure<E>,
    pub rollback_failure: Option<E>,
}

pub struct DurableJobPostgresStore<T, S> {
    db: T,
    sql: DurableJobClaimStatements,
    snapshot: S,
    now: fn() -> OffsetDateTime,
    retry_defaults: DurableJobAcquirePolicy,
}

impl<T: DurableJobProgressTransaction, S: FnMut(&T::Row) -> Value> DurableJobPostgresStore<T, S> {
    pub fn new(
        db: T,
        sql: DurableJobClaimStatements,
        snapshot: S,
        now: fn() -> OffsetDateTime,
    ) -> Self {
        Self {
            db,
            sql,
            snapshot,
            now,
            retry_defaults: DurableJobAcquirePolicy::default(),
        }
    }

    /// Set the owning context's store-wide defaults. Releasing a claim uses
    /// these, not any per-poll policy override or the claim's previous TTL.
    pub fn with_retry_defaults(mut self, retry_defaults: DurableJobAcquirePolicy) -> Self {
        self.retry_defaults = retry_defaults;
        self
    }

    async fn checkpoint(
        &mut self,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        result: Option<&Value>,
    ) -> Result<bool, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        self.db.begin().await.map_err(Begin)?;
        let updated = self
            .db
            .update(&self.sql.update, claim, progress, result)
            .await
            .map_err(Update)?;
        Ok(self
            .publish_and_commit(claim.job_id, updated)
            .await?
            .is_some())
    }

    async fn publish_and_commit(
        &mut self,
        expected_job: &str,
        updated: Option<(String, T::Row)>,
    ) -> Result<Option<T::Row>, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        if let Some((job_id, row)) = &updated {
            if job_id != expected_job {
                return Err(UnexpectedJob);
            }
            self.append_and_notify(job_id, row).await?;
        }
        self.db.commit().await.map_err(CommitUnconfirmed)?;
        Ok(updated.map(|(_, row)| row))
    }

    async fn append_and_notify(
        &mut self,
        job_id: &str,
        row: &T::Row,
    ) -> Result<(), DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        let snapshot = (self.snapshot)(row);
        let sequence = self
            .db
            .append_status(&self.sql.append, job_id, &snapshot)
            .await
            .map_err(Append)?
            .filter(|value| *value > 0)
            .ok_or(InvalidSequence)?;
        let notice = durable_job_status_notice(job_id, sequence, (self.now)())?;
        self.db
            .notify_status(NOTIFY_STATUS, &self.sql.notify_channel, &notice)
            .await
            .map_err(Notify)?;
        Ok(())
    }

    fn require_drained(&self) -> Result<(), DurableJobWriteError<T::Error>> {
        if self.db.drained() {
            Ok(())
        } else {
            Err(DurableJobWriteError {
                cause: DurableJobPostgresFailure::DrainUnconfirmed,
                rollback_failure: None,
            })
        }
    }

    async fn finish_or_rollback<R>(
        &mut self,
        result: Result<R, DurableJobPostgresFailure<T::Error>>,
    ) -> Result<R, DurableJobWriteError<T::Error>> {
        match result {
            Ok(outcome) => Ok(outcome),
            Err(cause) => {
                let rollback_failure = if self.db.drained() {
                    None
                } else {
                    self.db.rollback().await.err()
                };
                Err(DurableJobWriteError {
                    cause,
                    rollback_failure,
                })
            }
        }
    }
}

impl<T: DurableJobEnqueueTransaction, S: FnMut(&T::Row) -> Value> DurableJobPostgresStore<T, S> {
    /// Insert an already authorized job. Return its row only after the insert,
    /// first status event and wake commit together.
    pub async fn enqueue(
        &mut self,
        mut request: DurableJobEnqueueRequest<'_>,
    ) -> Result<T::Row, DurableJobWriteError<T::Error>> {
        self.require_drained()?;
        request.event_context = request.event_context.filter(|value| !value.is_null());
        let result = self.write_enqueue(request).await;
        self.finish_or_rollback(result)
            .await?
            .ok_or(DurableJobWriteError {
                cause: DurableJobPostgresFailure::MissingEnqueuedJob,
                rollback_failure: None,
            })
    }

    async fn write_enqueue(
        &mut self,
        bindings: DurableJobEnqueueRequest<'_>,
    ) -> Result<Option<T::Row>, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        let job_id = bindings.job_id;
        self.db.begin().await.map_err(Begin)?;
        let inserted = self
            .db
            .insert_job(&self.sql.enqueue, bindings)
            .await
            .map_err(Enqueue)?;
        self.publish_and_commit(job_id, inserted).await
    }
}

impl<T: DurableJobTerminalTransaction, S: FnMut(&T::Row) -> Value> DurableJobPostgresStore<T, S> {
    /// Return false on an expired or superseded claim. Publish no event or
    /// wake in that case. True means the terminal row, event and wake committed.
    pub async fn finish(
        &mut self,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        outcome: DurableJobTerminalOutcome<'_>,
    ) -> Result<bool, DurableJobWriteError<T::Error>> {
        self.require_drained()?;
        let result = self.write_terminal(claim, progress, outcome).await;
        self.finish_or_rollback(result).await
    }

    async fn write_terminal(
        &mut self,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        outcome: DurableJobTerminalOutcome<'_>,
    ) -> Result<bool, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        self.db.begin().await.map_err(Begin)?;
        let sql = match outcome {
            DurableJobTerminalOutcome::Completed(_) => &self.sql.complete,
            DurableJobTerminalOutcome::Failed(_) => &self.sql.fail,
        };
        let row = self
            .db
            .finalize(sql, claim.job_id, claim.owner_id, progress, outcome)
            .await
            .map_err(Finalize)?;
        Ok(self.publish_and_commit(claim.job_id, row).await?.is_some())
    }
}

impl<T: DurableJobReleaseTransaction, S: FnMut(&T::Row) -> Value> DurableJobPostgresStore<T, S> {
    /// Return the live claim to the queue without resetting its attempts.
    pub async fn release(
        &mut self,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        result: Option<Option<&Value>>,
    ) -> Result<bool, DurableJobWriteError<T::Error>> {
        self.require_drained()?;
        let json_null = Value::Null;
        let (backoff_base_ms, backoff_max_ms) = self.retry_defaults.backoff();
        let bindings = DurableJobReleaseBindings {
            job_id: claim.job_id,
            owner_id: claim.owner_id,
            progress,
            result: result.map(|value| value.unwrap_or(&json_null)),
            backoff_base_ms,
            backoff_max_ms,
        };
        let returned = self.write_release(bindings).await;
        self.finish_or_rollback(returned).await
    }

    async fn write_release(
        &mut self,
        bindings: DurableJobReleaseBindings<'_>,
    ) -> Result<bool, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        let job_id = bindings.job_id;
        self.db.begin().await.map_err(Begin)?;
        let updated = self
            .db
            .release_claim(&self.sql.release, bindings)
            .await
            .map_err(Release)?;
        Ok(self.publish_and_commit(job_id, updated).await?.is_some())
    }
}

impl<T: DurableJobCancelTransaction, S: FnMut(&T::Row) -> Value> DurableJobPostgresStore<T, S> {
    /// For an already authorized operator, cancel a job in an allowed status.
    /// Unlike a worker finishing its claim, this fences by status, not lease.
    pub async fn cancel(
        &mut self,
        job_id: &str,
        progress: &Value,
        error_message: &str,
        allowed_statuses: &[DurableJobStatus],
    ) -> Result<Option<T::Row>, DurableJobWriteError<T::Error>> {
        self.require_drained()?;
        let statuses = operator_statuses(
            allowed_statuses,
            [DurableJobStatus::Queued, DurableJobStatus::Running],
        );
        let result = self
            .write_cancel(job_id, progress, error_message, &statuses)
            .await;
        self.finish_or_rollback(result).await
    }

    async fn write_cancel(
        &mut self,
        job_id: &str,
        progress: &Value,
        error_message: &str,
        statuses: &[&str],
    ) -> Result<Option<T::Row>, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        self.db.begin().await.map_err(Begin)?;
        let updated = self
            .db
            .cancel_job(&self.sql.cancel, job_id, progress, error_message, statuses)
            .await
            .map_err(Cancel)?;
        self.publish_and_commit(job_id, updated).await
    }
}

impl<T: DurableJobRequeueTransaction, S: FnMut(&T::Row) -> Value> DurableJobPostgresStore<T, S> {
    /// For an already authorized operator, reset the job to queued. Return
    /// nothing when the status or optional expired-claim fence refuses.
    pub async fn requeue(
        &mut self,
        request: DurableJobRequeueRequest<'_>,
    ) -> Result<Option<T::Row>, DurableJobWriteError<T::Error>> {
        self.require_drained()?;
        let statuses = operator_statuses(
            request.allowed_statuses,
            [DurableJobStatus::Failed, DurableJobStatus::Completed],
        );
        let json_null = Value::Null;
        let bindings = DurableJobRequeueBindings {
            job_id: request.job_id,
            progress: request.progress,
            result: request.result.map(|value| value.unwrap_or(&json_null)),
            error_message: request.error_message,
            allowed_statuses: &statuses,
            require_expired_claim: request.require_expired_claim,
        };
        let result = self.write_requeue(bindings).await;
        self.finish_or_rollback(result).await
    }

    async fn write_requeue(
        &mut self,
        bindings: DurableJobRequeueBindings<'_>,
    ) -> Result<Option<T::Row>, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        let job_id = bindings.job_id;
        self.db.begin().await.map_err(Begin)?;
        let updated = self
            .db
            .requeue_job(&self.sql.requeue, bindings)
            .await
            .map_err(Requeue)?;
        self.publish_and_commit(job_id, updated).await
    }
}

fn operator_statuses(
    explicit: &[DurableJobStatus],
    defaults: [DurableJobStatus; 2],
) -> Vec<&'static str> {
    let statuses = if explicit.is_empty() {
        &defaults[..]
    } else {
        explicit
    };
    let mut unique = Vec::with_capacity(4);
    for status in statuses.iter().map(|status| status.as_str()) {
        if !unique.contains(&status) {
            unique.push(status);
        }
    }
    unique
}

fn durable_job_status_notice<E>(
    job_id: &str,
    sequence: i32,
    now: OffsetDateTime,
) -> Result<String, DurableJobPostgresFailure<E>> {
    use DurableJobPostgresFailure::*;
    let now = now
        .checked_to_offset(UtcOffset::UTC)
        .ok_or(NoticeTimeOutOfRange)?;
    let year = now.year();
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!(
            "{}{:06}",
            if year < 0 { '-' } else { '+' },
            year.unsigned_abs()
        )
    };
    let (month, day, hour, minute, second, millisecond) = (
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond(),
    );
    let emitted_at =
        format!("{year}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millisecond:03}Z");
    durable_job_event_notice(DURABLE_JOB_STORE_SOURCE, job_id, sequence, &emitted_at)
        .ok_or(NoticeTooLarge)
}

/// The wake of one appended status event, at an instant as `toISOString` writes
/// it. None when it is too long to send, which the incumbent refuses too.
pub fn durable_job_event_notice(
    source: &str,
    job_id: &str,
    sequence: i32,
    emitted_at: &str,
) -> Option<String> {
    let job_id = Value::String(job_id.to_owned());
    // JSON encoding is limited to the opaque job ID and the acknowledged
    // sequence; neither the job row nor its event snapshot enters the wake.
    let payload = format!(
        concat!(
            r#"{{"schemaVersion":1,"payloadVersion":1,"kind":"durable-job.event","source":"{source}","#,
            r#""emittedAt":"{emitted_at}","payload":{{"jobId":{job_id},"sequence":{sequence}}}}}"#,
        ),
        source = source,
        emitted_at = emitted_at,
        job_id = job_id,
        sequence = sequence,
    );
    (payload.len() <= NOTIFY_MAX_BYTES).then_some(payload)
}

impl<T: DurableJobProgressTransaction, S: FnMut(&T::Row) -> Value>
    DurableJobClaimStore<Value, Value> for DurableJobPostgresStore<T, S>
{
    type Error = DurableJobWriteError<T::Error>;

    async fn renew_claim(&mut self, claim: DurableJobClaim<'_>) -> Result<bool, Self::Error> {
        use DurableJobPostgresFailure::*;
        let result = if self.db.drained() {
            match self.db.renew_autocommit(&self.sql.renew, claim).await {
                Ok(0) => Ok(false),
                Ok(1) => Ok(true),
                Ok(count) => Err(UnexpectedRenewRows(count)),
                Err(error) => Err(Renew(error)),
            }
        } else {
            Err(DrainUnconfirmed)
        };
        result.map_err(|cause| DurableJobWriteError {
            cause,
            rollback_failure: None,
        })
    }

    async fn update_progress(
        &mut self,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        result: Option<Option<&Value>>,
    ) -> Result<bool, Self::Error> {
        self.require_drained()?;
        let json_null = Value::Null;
        let result = result.map(|value| value.unwrap_or(&json_null));
        let updated = self.checkpoint(claim, progress, result).await;
        self.finish_or_rollback(updated).await
    }
}

/// The TypeScript stores, for the tests that hold a statement to theirs.
#[cfg(test)]
mod incumbent {
    pub const STORE: &str = include_str!("../../durable-job-store.ts");
    pub const UNITS: &str = include_str!("../../durable-job-work-units.ts");

    /// A statement without any white space, which the two lay out differently.
    pub fn bare(sql: &str) -> String {
        sql.lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .flat_map(str::split_whitespace)
            .collect()
    }

    /// The nth template literal after `marker`, from 0.
    pub fn template(source: &str, marker: &str, nth: usize) -> String {
        let after = source.split(marker).nth(1).unwrap();
        after.split('`').nth(2 * nth + 1).unwrap().to_owned()
    }
}

#[cfg(test)]
#[path = "durable_job_postgres_tests.rs"]
mod tests;
