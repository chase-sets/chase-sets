use crate::HeldWorkerLease;

const RECORD_RUNNER_STATUS: &str = "INSERT INTO platform_runner_statuses (
           runner_name,
           runner_kind,
           owner_id,
           fencing_token,
           state,
           last_processed,
           last_error,
           last_ran_at,
           updated_at
         ) VALUES ($1, $2, $3, $4::bigint, $5, $6, $7, now(), now())
         ON CONFLICT (runner_name)
         DO UPDATE SET
           runner_kind = EXCLUDED.runner_kind,
           owner_id = EXCLUDED.owner_id,
           fencing_token = EXCLUDED.fencing_token,
           state = EXCLUDED.state,
           last_processed = EXCLUDED.last_processed,
           last_error = EXCLUDED.last_error,
           last_ran_at = EXCLUDED.last_ran_at,
           updated_at = EXCLUDED.updated_at
         WHERE platform_runner_statuses.fencing_token IS NULL
            OR EXCLUDED.fencing_token IS NULL
            OR EXCLUDED.fencing_token >= platform_runner_statuses.fencing_token
            OR (EXCLUDED.runner_kind = 'job'
                AND platform_runner_statuses.updated_at < now() - interval '2 minutes')";

pub const DEFAULT_RUNNER_STATUS_HEARTBEAT_MS: u64 = 60_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LeasedRunnerStatus<'a> {
    Starting,
    Completed { processed: u64 },
    Degraded { processed: u64, message: &'a str },
    Failed { message: &'a str },
}

pub struct RunnerStatusBindings<'a> {
    pub runner_name: &'a str,
    pub runner_kind: &'a str,
    pub owner_id: &'a str,
    pub fencing_token: i64,
    pub state: &'static str,
    pub last_processed: i32,
    pub last_error: Option<&'a str>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum RunnerStatusPublication {
    Unchanged,
    Recorded,
    Superseded,
}

#[derive(Debug, Eq, PartialEq)]
pub enum RunnerStatusError<E> {
    InactiveLease,
    WrongLease,
    ProcessedOutOfRange,
    Execute(E),
    UnexpectedRows(u64),
}

struct PublishedStatus {
    state: &'static str,
    submitted_at_ms: u64,
}

/// Publication cache for one registered runner. Only calls the caller's fixed
/// control-plane capability; it never selects a database or opens a connection.
pub struct WorkerRunnerStatus<'a> {
    runner_name: &'a str,
    runner_kind: &'a str,
    lease_name: &'a str,
    heartbeat_interval_ms: u64,
    previous: Option<PublishedStatus>,
}

impl<'a> WorkerRunnerStatus<'a> {
    pub const fn new(
        runner_name: &'a str,
        runner_kind: &'a str,
        lease_name: &'a str,
        heartbeat_interval_ms: u64,
    ) -> Self {
        Self {
            runner_name,
            runner_kind,
            lease_name,
            heartbeat_interval_ms,
            previous: None,
        }
    }

    /// The caller drains this future if shutdown starts after submission. The
    /// upsert compares fencing tokens even if the lease is lost during the write.
    pub async fn publish<E>(
        &mut self,
        held: &HeldWorkerLease,
        monotonic_ms: impl FnOnce() -> u64,
        status: LeasedRunnerStatus<'_>,
        write: impl AsyncFnOnce(&'static str, RunnerStatusBindings<'_>) -> Result<u64, E>,
    ) -> Result<RunnerStatusPublication, RunnerStatusError<E>> {
        let lease = held.receipt();
        if lease.lease_name != self.lease_name {
            return Err(RunnerStatusError::WrongLease);
        }
        let now = monotonic_ms();
        if !held.is_active(now) {
            return Err(RunnerStatusError::InactiveLease);
        }

        let (state, processed, message, force) = match status {
            LeasedRunnerStatus::Starting => ("running", 0, None, false),
            LeasedRunnerStatus::Completed { processed: 0 } => ("caught-up", 0, None, false),
            LeasedRunnerStatus::Completed { processed } => ("running", processed, None, true),
            LeasedRunnerStatus::Degraded { processed, message } => {
                ("degraded", processed, Some(message), true)
            }
            LeasedRunnerStatus::Failed { message } => ("error", 0, Some(message), true),
        };
        let processed =
            i32::try_from(processed).map_err(|_| RunnerStatusError::ProcessedOutOfRange)?;
        // Only start and zero-work completion are deduplicated. For the latter,
        // `caught-up` implies the same processed count and null error as before.
        if !force
            && let Some(previous) = &self.previous
            && now.saturating_sub(previous.submitted_at_ms) < self.heartbeat_interval_ms
            && if state == "running" {
                matches!(previous.state, "running" | "caught-up")
            } else {
                previous.state == state
            }
        {
            return Ok(RunnerStatusPublication::Unchanged);
        }

        let rows = write(
            RECORD_RUNNER_STATUS,
            RunnerStatusBindings {
                runner_name: self.runner_name,
                runner_kind: self.runner_kind,
                owner_id: &lease.owner_id,
                fencing_token: lease.fencing_token,
                state,
                last_processed: processed,
                last_error: message,
            },
        )
        .await
        .map_err(RunnerStatusError::Execute)?;
        let publication = match rows {
            0 => RunnerStatusPublication::Superseded,
            1 => RunnerStatusPublication::Recorded,
            other => return Err(RunnerStatusError::UnexpectedRows(other)),
        };
        // The incumbent remembers a successful statement even when PostgreSQL
        // fences the write out. Transport errors do not advance this cache.
        self.previous = Some(PublishedStatus {
            state,
            submitted_at_ms: now,
        });
        Ok(publication)
    }
}

#[cfg(test)]
#[path = "worker_runner_status_tests.rs"]
mod tests;
