use std::future::Future;

use serde_json::json;
use time::{OffsetDateTime, UtcOffset};

const RECORD: &str = r#"INSERT INTO platform_projection_checkpoint_readiness (
  checkpoint_key, source_context_name, target_context_name, projection_name,
  ready_position, ready_cursor, schema_version, payload_version, correlation_id,
  metadata, recorded_at, expires_at
)
VALUES ($1, $2, $3, $4, $5::bigint, $6, $7, $8, $9, $10::jsonb, $11::timestamptz, $12::timestamptz)
ON CONFLICT (checkpoint_key, source_context_name)
DO UPDATE SET
  target_context_name = EXCLUDED.target_context_name,
  projection_name = EXCLUDED.projection_name,
  ready_position = GREATEST(platform_projection_checkpoint_readiness.ready_position, EXCLUDED.ready_position),
  ready_cursor = CASE
    WHEN EXCLUDED.ready_position >= platform_projection_checkpoint_readiness.ready_position
      THEN EXCLUDED.ready_cursor
    ELSE platform_projection_checkpoint_readiness.ready_cursor
  END,
  schema_version = GREATEST(platform_projection_checkpoint_readiness.schema_version, EXCLUDED.schema_version),
  payload_version = GREATEST(platform_projection_checkpoint_readiness.payload_version, EXCLUDED.payload_version),
  correlation_id = COALESCE(EXCLUDED.correlation_id, platform_projection_checkpoint_readiness.correlation_id),
  metadata = platform_projection_checkpoint_readiness.metadata || EXCLUDED.metadata,
  recorded_at = EXCLUDED.recorded_at,
  expires_at = GREATEST(platform_projection_checkpoint_readiness.expires_at, EXCLUDED.expires_at)
RETURNING checkpoint_key, source_context_name, target_context_name, projection_name,
  ready_position, ready_cursor, schema_version, payload_version, correlation_id,
  metadata, recorded_at, expires_at"#;

const SATISFY: &str = r#"UPDATE platform_projection_checkpoint_waiters
SET satisfied_at = COALESCE(satisfied_at, now())
WHERE checkpoint_key = $1
  AND source_context_name = $2
  AND required_position <= $3::bigint
  AND expires_at > now()
  AND satisfied_at IS NULL"#;
const NOTIFY: &str = "SELECT pg_notify($1, $2)";
const CHANNEL: &str = "platform_projection_checkpoint_readiness";
const NOTIFICATION_BYTES: usize = 4 * 1024;
const READINESS_TTL_MS: i64 = 10 * 60 * 1000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PollCheckpoint<'a> {
    pub key: &'a str,
    pub source: &'a str,
    pub target: &'a str,
    pub projection: &'a str,
    pub position: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CheckpointReadyBinding<'a> {
    Text(&'a str),
    NullText,
    Position(i64),
    Version(i32),
    Json(&'a str),
    Timestamp(OffsetDateTime),
}

#[derive(Debug, Eq, PartialEq)]
pub struct CheckpointReadyRow {
    pub key: String,
    pub source: String,
    pub target: String,
    pub projection: String,
    pub position: i64,
    pub cursor: Option<String>,
    pub correlation_id: Option<String>,
}

/// The caller provides one bounded work-signal transaction, never a source or
/// projection connection. After `begin`, every operation uses that connection;
/// cancellation and failed startup must roll back or discard it. `commit`
/// must not report success when PostgreSQL ended the transaction with ROLLBACK.
pub trait CheckpointReadyTransaction {
    type Error;

    /// True only when no transaction can still act: commit or rollback was
    /// confirmed, or the owning connection definitively stopped. A failed
    /// cleanup or a dropped client handle alone is not confirmation.
    fn checkpoint_ready_drained(&self) -> bool;

    fn begin(&mut self) -> impl Future<Output = Result<(), Self::Error>>;
    fn upsert(
        &mut self,
        statement: &'static str,
        bindings: [CheckpointReadyBinding<'_>; 12],
    ) -> impl Future<Output = Result<Vec<CheckpointReadyRow>, Self::Error>>;
    fn execute(
        &mut self,
        statement: &'static str,
        bindings: &[CheckpointReadyBinding<'_>],
    ) -> impl Future<Output = Result<(), Self::Error>>;
    fn commit(&mut self) -> impl Future<Output = Result<(), Self::Error>>;
    fn rollback(&mut self) -> impl Future<Output = Result<(), Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum CheckpointReadyErrorCause<E> {
    InvalidInput,
    DrainUnconfirmed,
    LeaseLost,
    Begin(E),
    Upsert(E),
    UnexpectedRow,
    SatisfyWaiters(E),
    Notify(E),
    CommitUnconfirmed(E),
}

#[derive(Debug, Eq, PartialEq)]
pub struct CheckpointReadyError<E> {
    pub cause: CheckpointReadyErrorCause<E>,
    pub rollback_failure: Option<E>,
}

/// Port of `recordCheckpointReady` for the polling worker only. It does not
/// accept arbitrary metadata, cursors, caller correlation IDs, or TTL policy.
/// The returned row's actual position/cursor drive the notification; this
/// call only satisfies waiters up to the position the polling pass requested.
/// Do not submit a commit after observed lease loss. This local check does
/// not fence a commit already submitted on the work-signal connection.
pub async fn record_poll_checkpoint_ready<D: CheckpointReadyTransaction>(
    db: &mut D,
    checkpoint: PollCheckpoint<'_>,
    mut now_ms: impl FnMut() -> i64,
    lease_active: impl Fn() -> bool,
) -> Result<CheckpointReadyRow, CheckpointReadyError<D::Error>> {
    use CheckpointReadyErrorCause as Cause;

    if !db.checkpoint_ready_drained() {
        return Err(CheckpointReadyError {
            cause: Cause::DrainUnconfirmed,
            rollback_failure: None,
        });
    }
    let recorded_at = now_ms();
    let times =
        utc_time(recorded_at).zip(recorded_at.checked_add(READINESS_TTL_MS).and_then(utc_time));
    let Some((recorded_at, expires_at)) = times.filter(|_| {
        checkpoint.position >= 0
            && [
                checkpoint.key,
                checkpoint.source,
                checkpoint.target,
                checkpoint.projection,
            ]
            .iter()
            .all(|identity| !identity.is_empty())
    }) else {
        return Err(CheckpointReadyError {
            cause: Cause::InvalidInput,
            rollback_failure: None,
        });
    };
    require_live(&lease_active).map_err(|cause| CheckpointReadyError {
        cause,
        rollback_failure: None,
    })?;
    db.begin().await.map_err(|error| CheckpointReadyError {
        cause: Cause::Begin(error),
        rollback_failure: None,
    })?;
    match record(
        db,
        checkpoint,
        recorded_at,
        expires_at,
        &mut now_ms,
        &lease_active,
    )
    .await
    {
        Ok(row) => Ok(row),
        Err(cause) => Err(CheckpointReadyError {
            cause,
            rollback_failure: db.rollback().await.err(),
        }),
    }
}

async fn record<D: CheckpointReadyTransaction>(
    db: &mut D,
    checkpoint: PollCheckpoint<'_>,
    recorded_at: OffsetDateTime,
    expires_at: OffsetDateTime,
    now_ms: &mut impl FnMut() -> i64,
    lease_active: &impl Fn() -> bool,
) -> Result<CheckpointReadyRow, CheckpointReadyErrorCause<D::Error>> {
    use CheckpointReadyBinding::{Json, NullText, Position, Text, Timestamp, Version};
    use CheckpointReadyErrorCause as Cause;

    require_live(lease_active)?;
    let rows = db
        .upsert(
            RECORD,
            [
                Text(checkpoint.key),
                Text(checkpoint.source),
                Text(checkpoint.target),
                Text(checkpoint.projection),
                Position(checkpoint.position),
                NullText,
                Version(1),
                Version(1),
                NullText,
                Json(r#"{"recordedBy":"projection-poll"}"#),
                Timestamp(recorded_at),
                Timestamp(expires_at),
            ],
        )
        .await
        .map_err(Cause::Upsert)?;
    require_live(lease_active)?;
    let Ok([row]) = <[_; 1]>::try_from(rows) else {
        return Err(Cause::UnexpectedRow);
    };
    if row.key != checkpoint.key
        || row.source != checkpoint.source
        || row.target != checkpoint.target
        || row.projection != checkpoint.projection
        || row.position < checkpoint.position
    {
        return Err(Cause::UnexpectedRow);
    }

    db.execute(
        SATISFY,
        &[
            Text(checkpoint.key),
            Text(checkpoint.source),
            Position(checkpoint.position),
        ],
    )
    .await
    .map_err(Cause::SatisfyWaiters)?;
    require_live(lease_active)?;
    if let Some(notice) = iso_utc(now_ms()).and_then(|emitted_at| notification(&row, &emitted_at)) {
        // A serialization refusal does not abort the durable readiness write.
        // A SQL/transport error here is different: do not claim a successful
        // commit on a potentially aborted transaction.
        require_live(lease_active)?;
        db.execute(NOTIFY, &[Text(CHANNEL), Text(&notice)])
            .await
            .map_err(Cause::Notify)?;
    }
    require_live(lease_active)?;
    db.commit().await.map_err(Cause::CommitUnconfirmed)?;
    Ok(row)
}

fn require_live<E>(lease_active: &impl Fn() -> bool) -> Result<(), CheckpointReadyErrorCause<E>> {
    if lease_active() {
        Ok(())
    } else {
        Err(CheckpointReadyErrorCause::LeaseLost)
    }
}

fn notification(row: &CheckpointReadyRow, emitted_at: &str) -> Option<String> {
    let mut envelope = json!({
        "schemaVersion": 1,
        "payloadVersion": 1,
        "kind": "projection.checkpoint-ready",
        "source": "platform-runtime.work-signal-store",
        "emittedAt": emitted_at,
        "payload": {
            "checkpointKey": row.key,
            "sourceContextName": row.source,
            "targetContextName": row.target,
            "projectionName": row.projection,
            "readyPosition": row.position.to_string(),
            "readyCursor": row.cursor,
        },
    });
    if let Some(correlation_id) = row.correlation_id.as_deref().filter(|id| !id.is_empty()) {
        envelope["correlationId"] = correlation_id.into();
    }
    let notice = envelope.to_string();
    (notice.len() <= NOTIFICATION_BYTES).then_some(notice)
}

fn utc_time(ms: i64) -> Option<OffsetDateTime> {
    let date = OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .ok()?
        .to_offset(UtcOffset::UTC);
    // Application timestamps are four-digit ISO UTC years.
    (1..=9999).contains(&date.year()).then_some(date)
}

fn iso_utc(ms: i64) -> Option<String> {
    let date = utc_time(ms)?;
    let (year, month, day) = date.to_calendar_date();
    let (hour, minute, second, millis) = date.to_hms_milli();
    let month = u8::from(month);
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z"
    ))
}

#[cfg(test)]
#[path = "poll_checkpoint_ready_tests.rs"]
mod tests;
