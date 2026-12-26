//! The statements a lane of one durable job workflow runs in transactions its
//! caller owns, as the native host's lanes do. They are the store's own, so a
//! TypeScript lane and a native one can take turns over the same tables. Only
//! `park` and `resume` are new: they keep a claim between two passes of a lane.
//!
//! Counts and backoffs bind as `int4`, kinds and statuses as `text[]`, all else as
//! text.
use super::{
    CLAIM_FENCE, COLUMNS, DurableJobClaimStatements, InvalidDurableJobIdentifier,
    qualified_job_columns,
};

/// How long a job waits after a stopping worker gave it back, so that a write
/// that worker already sent settles before the next claim.
pub const DURABLE_JOB_HANDOFF_DELAY_MS: i32 = 10_000;

/// What the owner of a parked claim ends in while the job is on its last attempt.
const LAST: &str = "~last";

/// Each but `renew` and `park` returns the jobs it changed, and each but
/// `exhaust`, `claim`, `cancel`, `append` and `resume` changes only its owner's live
/// claim.
pub struct DurableJobLaneStatements {
    /// Fails jobs that have no attempt left, 25 at most: kinds, attempts, reason.
    pub exhaust: String,
    /// Claims the oldest eligible job, which counts an attempt: owner, TTL,
    /// kinds, attempts, backoff base, backoff cap.
    pub claim: String,
    /// Job, owner, TTL.
    pub renew: String,
    /// Job, owner, progress, result (NULL keeps it), TTL.
    pub update: String,
    /// Requeues the job with its attempt counted: job, owner, progress, result
    /// (NULL keeps it), backoff base, backoff cap.
    pub release: String,
    /// Requeues the job with its attempt refunded. Only for a worker that is
    /// stopping: job, owner, delay.
    pub hand_off: String,
    /// Job, owner, progress, result.
    pub complete: String,
    /// Job, owner, progress, message.
    pub fail: String,
    /// Fails a job nobody claimed: job, progress, message, statuses it may have.
    pub cancel: String,
    /// Appends the job's next status event and returns its sequence: job,
    /// snapshot.
    pub append: String,
    /// Leaves the claim to the lane's next pass: job, owner, TTL, parked owner,
    /// attempts. One on its last attempt counts one less while it waits, and its owner
    /// ends in `~last`: were its time to pass before that pass comes, `exhaust` would
    /// fail a job that was going well.
    pub park: String,
    /// Takes the oldest claim left so, on the attempt it was claimed with, a last one
    /// included, even one whose time has passed, unless another claim took it since:
    /// parked owner, owner, TTL, kinds. The claim of a worker that died was not left
    /// so: it expires, and the next claim counts another attempt.
    pub resume: String,
}

impl DurableJobLaneStatements {
    pub fn new(
        jobs: &str,
        events: &str,
        notify_channel: &str,
    ) -> Result<Self, InvalidDurableJobIdentifier> {
        let store = DurableJobClaimStatements::new(jobs, events, notify_channel)?;
        let columns = qualified_job_columns();
        Ok(Self {
            exhaust: store.acquire.exhaust,
            claim: store.acquire.claim,
            renew: store.renew,
            update: store.update,
            release: store.release,
            hand_off: format!(
                "UPDATE {jobs}
                 SET status = 'queued', claim_owner_id = NULL, claimed_until = NULL,
                     attempt_count = GREATEST(attempt_count - 1, 0),
                     next_eligible_at = now() + ($3::text || ' milliseconds')::interval,
                     updated_at = now()
                 {CLAIM_FENCE}
                 RETURNING {COLUMNS}"
            ),
            complete: store.complete,
            fail: store.fail,
            cancel: store.cancel,
            append: store.append,
            park: format!(
                "UPDATE {jobs}
                 SET claim_owner_id = $4::text
                       || CASE WHEN attempt_count >= $5::integer THEN '{LAST}' ELSE '' END,
                     claimed_until = now() + ($3::text || ' milliseconds')::interval,
                     attempt_count = LEAST(attempt_count, $5::integer - 1),
                     updated_at = now()
                 {CLAIM_FENCE}"
            ),
            resume: format!(
                "WITH parked AS (
                   SELECT job_id FROM {jobs}
                   WHERE claim_owner_id IN ($1::text, $1::text || '{LAST}') AND status = 'running'
                     AND job_kind = ANY($4::text[])
                   ORDER BY created_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED
                 )
                 UPDATE {jobs} AS job
                 SET claim_owner_id = $2,
                     claimed_until = now() + ($3::text || ' milliseconds')::interval,
                     attempt_count = job.attempt_count
                       + CASE WHEN job.claim_owner_id = $1::text THEN 0 ELSE 1 END,
                     updated_at = now()
                 FROM parked WHERE job.job_id = parked.job_id RETURNING {columns}"
            ),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::{DURABLE_JOB_EXHAUSTED_REASON, incumbent::*};
    use super::*;

    const JOBS: &str = "some_jobs";
    const EVENTS: &str = "some_job_events";

    fn stored(marker: &str, nth: usize) -> String {
        template(STORE, marker, nth)
            .replace("${jobsTable}", JOBS)
            .replace("${eventsTable}", EVENTS)
            .replace("${DURABLE_JOB_COLUMNS}", COLUMNS)
            .replace(
                "${DURABLE_JOB_COLUMNS_FOR_JOB_ALIAS}",
                &qualified_job_columns(),
            )
    }

    #[test]
    fn a_lane_runs_the_store_s_own_statements() {
        let sql = DurableJobLaneStatements::new(JOBS, EVENTS, EVENTS).unwrap();
        for (ours, marker, nth) in [
            (&sql.exhaust, "claimNext: async (input) => {", 0),
            (&sql.claim, "claimNext: async (input) => {", 1),
            (&sql.renew, "renewClaim: async (input) => {", 0),
            (&sql.update, "updateProgress: async (input) => {", 0),
            (&sql.release, "releaseClaim: async (input) => {", 0),
            (&sql.hand_off, "handOffClaim: async (input) => {", 0),
            (&sql.complete, "complete: async (input) => {", 0),
            (&sql.fail, "fail: async (input) => {", 0),
            (&sql.cancel, "cancel: async (input) => {", 0),
            (&sql.append, "async function appendEvent(", 0),
        ] {
            assert_eq!(bare(ours), bare(&stored(marker, nth)), "{marker} {nth}");
        }
        assert!(bare(STORE).contains(&bare(&format!(
            "const DURABLE_JOB_CLAIM_EXHAUSTION_REASON = \"{DURABLE_JOB_EXHAUSTED_REASON}\";"
        ))));
        assert!(STORE.contains("const DURABLE_JOB_HANDOFF_DELAY_MS = 10_000;"));
        assert_eq!(DURABLE_JOB_HANDOFF_DELAY_MS, 10_000);
    }

    #[test]
    fn a_claim_is_kept_between_passes_without_counting_an_attempt() {
        let sql = DurableJobLaneStatements::new(JOBS, EVENTS, EVENTS).unwrap();
        assert!(sql.park.contains(CLAIM_FENCE));
        // A last attempt alone counts one less, for as long as its owner's name says so.
        for (statement, part) in [
            (
                &sql.park,
                "claim_owner_id = $4::text || CASE WHEN attempt_count >= $5::integer THEN '~last' ELSE '' END,",
            ),
            (
                &sql.park,
                "attempt_count = LEAST(attempt_count, $5::integer - 1),",
            ),
            // Whoever claims a job changes its owner, so one still parked is free.
            (
                &sql.resume,
                "WHERE claim_owner_id IN ($1::text, $1::text || '~last') AND status = 'running'",
            ),
            (
                &sql.resume,
                "attempt_count = job.attempt_count + CASE WHEN job.claim_owner_id = $1::text THEN 0 ELSE 1 END,",
            ),
        ] {
            assert!(bare(statement).contains(&bare(part)), "{statement}");
            assert_eq!(statement.matches("attempt_count =").count(), 1);
        }
        assert!(!sql.resume.contains("claimed_until >"));
        assert_eq!(
            DurableJobLaneStatements::new("Jobs", EVENTS, EVENTS).err(),
            Some(InvalidDurableJobIdentifier::JobsTable)
        );
    }
}
