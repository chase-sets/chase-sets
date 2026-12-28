//! Shared PostgreSQL lease protocol for realtime, durable-job SSE, and MCP limits.
pub mod lifecycle;
pub mod postgres;

use std::num::NonZeroU32;

const GLOBAL: &str = "global";

#[derive(Debug, Eq, PartialEq)]
pub struct CounterRow {
    pub counter_key: String,
    pub active_count: i32,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Reply {
    Done,
    Counters(Vec<CounterRow>),
    Affected(u64),
    Unexpected,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Command<'a> {
    Begin,
    /// Locks the counter rows of these keys, and of every account with an
    /// expired lease, in the order of their keys. Alone and before the count,
    /// so the next statement sees every lease committed before the lock.
    LockCounters([&'a str; 2]),
    /// Counts the unexpired leases under those locks. The leases are the count.
    CountLeases([&'a str; 2]),
    InsertLease {
        lease_id: &'a str,
        connection_key: &'a str,
        ttl_ms: NonZeroU32,
    },
    /// Stores the unexpired leases in the locked rows, for processes of the
    /// previous release, which read them.
    StoreCounters([&'a str; 2]),
    /// Skips a lease that another process is deleting, so nothing waits for
    /// one while it holds counters.
    CleanupExpired,
    Commit,
    Rollback,
    Renew {
        lease_id: &'a str,
        ttl_ms: NonZeroU32,
    },
    Release(&'a str),
    /// After a release deleted its lease. An acquire that counts between the
    /// two leaves the stored copy one too low until the next acquire.
    DecrementCounters([&'a str; 2]),
}

impl Command<'_> {
    pub const fn sql(&self) -> &'static str {
        match self {
            Self::Begin => "BEGIN",
            Self::LockCounters(_) =>
                "INSERT INTO platform_realtime_stream_counters (counter_key, active_count, updated_at)
                 SELECT key.counter_key, 0, now()
                 FROM (
                   SELECT unnest($1::text[])
                   UNION
                   SELECT 'connection:' || connection_key
                   FROM platform_realtime_stream_leases
                   WHERE expires_at <= now()
                 ) AS key(counter_key)
                 ORDER BY key.counter_key
                 ON CONFLICT (counter_key) DO UPDATE SET updated_at = EXCLUDED.updated_at",
            Self::CountLeases(_) =>
                "SELECT counter.counter_key, COUNT(lease.lease_id)::integer AS active_count
                 FROM unnest($1::text[]) AS counter(counter_key)
                 LEFT JOIN platform_realtime_stream_leases AS lease
                   ON lease.expires_at > now()
                  AND counter.counter_key IN ('global', 'connection:' || lease.connection_key)
                 GROUP BY counter.counter_key
                 ORDER BY counter.counter_key",
            Self::InsertLease { .. } =>
                "INSERT INTO platform_realtime_stream_leases (
                   lease_id,
                   connection_key,
                   expires_at,
                   acquired_at
                 ) VALUES (
                   $1,
                   $2,
                   now() + ($3::text || ' milliseconds')::interval,
                   now()
                 )",
            Self::StoreCounters(_) =>
                "UPDATE platform_realtime_stream_counters AS counter
                 SET active_count = (
                       SELECT COUNT(*)::integer
                       FROM platform_realtime_stream_leases AS lease
                       WHERE lease.expires_at > now()
                         AND counter.counter_key IN ('global', 'connection:' || lease.connection_key)
                     ),
                     updated_at = now()
                 WHERE counter.counter_key IN (
                   SELECT unnest($1::text[])
                   UNION
                   SELECT 'connection:' || connection_key
                   FROM platform_realtime_stream_leases
                   WHERE expires_at <= now()
                 )",
            Self::CleanupExpired =>
                "DELETE FROM platform_realtime_stream_leases
                 WHERE lease_id IN (
                   SELECT lease_id
                   FROM platform_realtime_stream_leases
                   WHERE expires_at <= now()
                   FOR UPDATE SKIP LOCKED
                 )",
            Self::Commit => "COMMIT",
            Self::Rollback => "ROLLBACK",
            Self::Renew { .. } =>
                "UPDATE platform_realtime_stream_leases
                 SET expires_at = now() + ($2::text || ' milliseconds')::interval
                 WHERE lease_id = $1
                   AND expires_at > now()",
            Self::Release(_) => "DELETE FROM platform_realtime_stream_leases WHERE lease_id = $1",
            Self::DecrementCounters(_) =>
                "UPDATE platform_realtime_stream_counters
                 SET active_count = GREATEST(0, active_count - 1), updated_at = now()
                 WHERE counter_key IN (
                   SELECT counter_key
                   FROM platform_realtime_stream_counters
                   WHERE counter_key = ANY($1::text[])
                   ORDER BY counter_key
                   FOR UPDATE
                 )",
        }
    }
}

/// Supply the Platform control connection, not a job's connection. Acquire
/// holds one session through BEGIN and confirmed COMMIT or ROLLBACK.
/// A host-owned task can keep driving these steps if the HTTP waiter exits.
pub trait LeaseSession: Send {
    type Error: Send;

    /// True only when the session is known to be idle and reusable.
    fn drained(&self) -> bool;

    /// Execute only `command.sql()`. Bind counter keys as one text array. Bind Insert/Renew TTL as decimal text. Confirm COMMIT by the server tag, never by a ROLLBACK tag.
    fn execute(
        &mut self,
        command: Command<'_>,
    ) -> impl Future<Output = Result<Reply, Self::Error>> + Send;
}

#[derive(Clone, Copy)]
pub struct Limits {
    pub global: NonZeroU32,
    pub per_connection: NonZeroU32,
    pub ttl_ms: NonZeroU32,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Failure<E> {
    Undrained,
    Operation(E),
    UnexpectedReply,
    InvalidCounters,
}

#[derive(Debug, Eq, PartialEq)]
pub struct AcquireError<E> {
    pub cause: Failure<E>,
    pub rollback_failure: Option<Failure<E>>,
}

#[derive(Debug, Eq, PartialEq)]
pub struct StreamLease {
    id: String,
    scoped_key: String,
    ttl_ms: NonZeroU32,
    pub active_connection_count: u32,
}

/// Lease IDs must come from the host's fresh unique ID generator, not a request.
/// Refused admission rolls back the expiry cleanup along with the rest of acquire.
pub async fn acquire<S: LeaseSession>(
    session: &mut S,
    lease_id: String,
    connection_key: &str,
    limits: Limits,
) -> Result<Option<StreamLease>, AcquireError<S::Error>> {
    if !session.drained() {
        return Err(AcquireError {
            cause: Failure::Undrained,
            rollback_failure: None,
        });
    }
    let scoped_key = format!("connection:{connection_key}");
    let result = reserve(session, &lease_id, connection_key, &scoped_key, limits).await;
    let result = match result {
        Ok(Some(count)) => end(session, Command::Commit).await.map(|()| count),
        Ok(None) => {
            end(session, Command::Rollback)
                .await
                .map_err(|cause| AcquireError {
                    cause,
                    rollback_failure: None,
                })?;
            return Ok(None);
        }
        Err(error) => Err(error),
    };
    match result {
        Ok(active_connection_count) => Ok(Some(StreamLease {
            id: lease_id,
            scoped_key,
            ttl_ms: limits.ttl_ms,
            active_connection_count,
        })),
        Err(cause) => {
            let rollback_failure = if session.drained() {
                None
            } else {
                end(session, Command::Rollback).await.err()
            };
            Err(AcquireError {
                cause,
                rollback_failure,
            })
        }
    }
}

async fn reserve<S: LeaseSession>(
    session: &mut S,
    lease_id: &str,
    connection_key: &str,
    scoped_key: &str,
    limits: Limits,
) -> Result<Option<u32>, Failure<S::Error>> {
    let keys = [GLOBAL, scoped_key];
    done(session, Command::Begin).await?;
    done(session, Command::LockCounters(keys)).await?;
    let Reply::Counters(rows) = session
        .execute(Command::CountLeases(keys))
        .await
        .map_err(Failure::Operation)?
    else {
        return Err(Failure::UnexpectedReply);
    };
    let read_count = |key| {
        rows.iter()
            .find(|row| row.counter_key == key)
            .and_then(|row| u32::try_from(row.active_count).ok())
            .ok_or(Failure::InvalidCounters)
    };
    if rows.len() != 2 {
        return Err(Failure::InvalidCounters);
    }
    let active_count = read_count(GLOBAL)?;
    let connection_count = read_count(keys[1])?;
    if connection_count > active_count {
        return Err(Failure::InvalidCounters);
    }
    if active_count >= limits.global.get() || connection_count >= limits.per_connection.get() {
        return Ok(None);
    }
    done(
        session,
        Command::InsertLease {
            lease_id,
            connection_key,
            ttl_ms: limits.ttl_ms,
        },
    )
    .await?;
    done(session, Command::StoreCounters(keys)).await?;
    done(session, Command::CleanupExpired).await?;
    Ok(Some(active_count + 1))
}

impl StreamLease {
    /// Renew only an unexpired lease; expiry never returns ownership.
    pub async fn renew<S: LeaseSession>(&self, session: &mut S) -> Result<bool, Failure<S::Error>> {
        if !session.drained() {
            return Err(Failure::Undrained);
        }
        match session
            .execute(Command::Renew {
                lease_id: &self.id,
                ttl_ms: self.ttl_ms,
            })
            .await
            .map_err(Failure::Operation)?
        {
            Reply::Affected(0) => Ok(false),
            Reply::Affected(1) => Ok(true),
            _ => Err(Failure::UnexpectedReply),
        }
    }

    /// Consume the local lease once. Releasing a lease already removed by
    /// cleanup is a no-op. An error after the delete is about the stored copy
    /// only: the place is free.
    pub async fn release<S: LeaseSession>(self, session: &mut S) -> Result<(), Failure<S::Error>> {
        if !session.drained() {
            return Err(Failure::Undrained);
        }
        match session
            .execute(Command::Release(&self.id))
            .await
            .map_err(Failure::Operation)?
        {
            Reply::Affected(0) => Ok(()),
            Reply::Affected(1) => {
                let keys = [GLOBAL, self.scoped_key.as_str()];
                done(session, Command::DecrementCounters(keys)).await
            }
            _ => Err(Failure::UnexpectedReply),
        }
    }
}

async fn done<S: LeaseSession>(
    session: &mut S,
    command: Command<'_>,
) -> Result<(), Failure<S::Error>> {
    match session.execute(command).await.map_err(Failure::Operation)? {
        Reply::Done => Ok(()),
        _ => Err(Failure::UnexpectedReply),
    }
}

async fn end<S: LeaseSession>(
    session: &mut S,
    command: Command<'_>,
) -> Result<(), Failure<S::Error>> {
    done(session, command).await?;
    if !session.drained() {
        return Err(Failure::Undrained);
    }
    Ok(())
}

#[cfg(test)]
#[path = "realtime_stream_lease_tests.rs"]
mod tests;
