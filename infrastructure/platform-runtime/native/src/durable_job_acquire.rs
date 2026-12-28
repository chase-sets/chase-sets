use std::collections::BTreeSet;
use std::future::Future;

use serde_json::Value;

use super::{
    DurableJobPostgresFailure, DurableJobPostgresStore, DurableJobProgressTransaction,
    DurableJobWriteError, qualified_job_columns,
};

pub const DURABLE_JOB_EXHAUSTED_REASON: &str = "Durable job retry attempts exhausted.";
const MAX_EXHAUSTED: usize = 25;
const CANDIDATE_STATUS: &str =
    "(status = 'queued' OR (status = 'running' AND claimed_until <= now()))";

pub(super) struct Statements {
    pub(super) exhaust: String,
    pub(super) claim: String,
}

impl Statements {
    pub(super) fn new(jobs: &str) -> Self {
        let columns = qualified_job_columns();
        Self {
            exhaust: format!(
                "WITH exhausted AS (
                   SELECT job_id FROM {jobs}
                   WHERE {CANDIDATE_STATUS}
                     AND attempt_count >= $2::integer
                     AND next_eligible_at <= now()
                     AND ($1::text[] IS NULL OR job_kind = ANY($1::text[]))
                   ORDER BY created_at ASC LIMIT {MAX_EXHAUSTED} FOR UPDATE SKIP LOCKED
                 )
                 UPDATE {jobs} AS job
                 SET status = 'failed', error_message = COALESCE(error_message, $3::text),
                     claim_owner_id = NULL, claimed_until = NULL,
                     completed_at = COALESCE(completed_at, now()), updated_at = now()
                 FROM exhausted WHERE job.job_id = exhausted.job_id RETURNING {columns}"
            ),
            claim: format!(
                "WITH claimable AS (
                   SELECT job_id FROM {jobs}
                   WHERE {CANDIDATE_STATUS}
                     AND attempt_count < $4::integer
                     AND next_eligible_at <= now()
                     AND ($3::text[] IS NULL OR job_kind = ANY($3::text[]))
                   ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED
                 )
                 UPDATE {jobs} AS job
                 SET status = 'running', claim_owner_id = $1,
                     claimed_until = now() + ($2::text || ' milliseconds')::interval,
                     attempt_count = job.attempt_count + 1,
                     next_eligible_at = now() + ($2::text || ' milliseconds')::interval
                       + (LEAST($6::numeric,
                         $5::numeric * power(2::numeric, LEAST(GREATEST(job.attempt_count, 0), 10))
                         )::integer::text || ' milliseconds')::interval,
                     started_at = COALESCE(job.started_at, now()), updated_at = now()
                 FROM claimable WHERE job.job_id = claimable.job_id RETURNING {columns}"
            ),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DurableJobAcquirePolicy {
    max_attempts: i32,
    backoff_base_ms: i32,
    backoff_max_ms: i32,
}

impl Default for DurableJobAcquirePolicy {
    fn default() -> Self {
        Self::new(10, 1_000, 60_000)
    }
}

impl DurableJobAcquirePolicy {
    pub fn new(max_attempts: u32, backoff_base_ms: u32, backoff_max_ms: u32) -> Self {
        let as_pg_integer = |value| i32::try_from(value).unwrap_or(i32::MAX);
        Self {
            max_attempts: as_pg_integer(max_attempts).max(1),
            backoff_base_ms: as_pg_integer(backoff_base_ms),
            backoff_max_ms: as_pg_integer(backoff_max_ms.max(backoff_base_ms)),
        }
    }

    pub fn max_attempts(self) -> i32 {
        self.max_attempts
    }

    /// The base and the cap of the wait before a retry, in milliseconds.
    pub fn backoff(self) -> (i32, i32) {
        (self.backoff_base_ms, self.backoff_max_ms)
    }
}

pub struct DurableJobAcquireRequest<'a> {
    pub owner_id: &'a str,
    pub ttl_ms: u64,
    pub job_kinds: &'a [&'a str],
    pub policy: DurableJobAcquirePolicy,
}

pub struct DurableJobAcquireBindings<'a> {
    pub owner_id: &'a str,
    pub ttl_ms: u64,
    pub job_kinds: Option<&'a [&'a str]>,
    pub max_attempts: i32,
    pub backoff_base_ms: i32,
    pub backoff_max_ms: i32,
}

/// Only the owning job-store adapter can implement the exhaustion hook. It
/// uses the same transaction, just like the incumbent's onClaimExhausted.
pub trait DurableJobAcquireTransaction: DurableJobProgressTransaction {
    fn exhaust_jobs(
        &mut self,
        sql: &str,
        job_kinds: Option<&[&str]>,
        max_attempts: i32,
        reason: &'static str,
    ) -> impl Future<Output = Result<Vec<(String, Self::Row)>, Self::Error>>;

    fn on_claim_exhausted(
        &mut self,
        row: &Self::Row,
        reason: &'static str,
    ) -> impl Future<Output = Result<(), Self::Error>>;

    /// Bind owner, TTL as decimal text, kinds array or SQL NULL, max attempts,
    /// retry base and retry cap, in that order.
    fn claim_candidate(
        &mut self,
        sql: &str,
        bindings: DurableJobAcquireBindings<'_>,
    ) -> impl Future<Output = Result<Option<(String, Self::Row)>, Self::Error>>;
}

impl<T: DurableJobAcquireTransaction, S: FnMut(&T::Row) -> Value> DurableJobPostgresStore<T, S> {
    /// The claim is not usable until the exhaustion and claim transaction is
    /// confirmed committed. A no-claim pass may still commit exhausted jobs.
    pub async fn claim_next(
        &mut self,
        request: DurableJobAcquireRequest<'_>,
    ) -> Result<Option<(String, T::Row)>, DurableJobWriteError<T::Error>> {
        self.require_drained()?;
        let result = self.claim_batch(request).await;
        self.finish_or_rollback(result).await
    }

    async fn claim_batch(
        &mut self,
        request: DurableJobAcquireRequest<'_>,
    ) -> Result<Option<(String, T::Row)>, DurableJobPostgresFailure<T::Error>> {
        use DurableJobPostgresFailure::*;
        let mut seen = BTreeSet::new();
        let kinds = request
            .job_kinds
            .iter()
            .copied()
            .filter(|kind| seen.insert(*kind))
            .collect::<Vec<_>>();
        let job_kinds = (!kinds.is_empty()).then_some(kinds.as_slice());
        self.db.begin().await.map_err(Begin)?;
        let exhausted = self
            .db
            .exhaust_jobs(
                &self.sql.acquire.exhaust,
                job_kinds,
                request.policy.max_attempts,
                DURABLE_JOB_EXHAUSTED_REASON,
            )
            .await
            .map_err(Exhaust)?;
        if exhausted.len() > MAX_EXHAUSTED {
            return Err(UnexpectedExhaustedCount(exhausted.len()));
        }
        for (job_id, row) in exhausted {
            self.append_and_notify(&job_id, &row).await?;
            self.db
                .on_claim_exhausted(&row, DURABLE_JOB_EXHAUSTED_REASON)
                .await
                .map_err(ExhaustedHook)?;
        }
        let claimed = self
            .db
            .claim_candidate(
                &self.sql.acquire.claim,
                DurableJobAcquireBindings {
                    owner_id: request.owner_id,
                    ttl_ms: request.ttl_ms,
                    job_kinds,
                    max_attempts: request.policy.max_attempts,
                    backoff_base_ms: request.policy.backoff_base_ms,
                    backoff_max_ms: request.policy.backoff_max_ms,
                },
            )
            .await
            .map_err(Acquire)?;
        if let Some((job_id, row)) = &claimed {
            self.append_and_notify(job_id, row).await?;
        }
        self.db.commit().await.map_err(CommitUnconfirmed)?;
        Ok(claimed)
    }
}

#[cfg(test)]
#[path = "durable_job_acquire_tests.rs"]
mod tests;
