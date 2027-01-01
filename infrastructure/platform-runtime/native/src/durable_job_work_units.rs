//! The statements of a durable job's work units, for a lane that owns its
//! transactions. They are the work unit store's own, but for `next`, for `park` and
//! `resume`, which keep a claim between two passes of a lane, and for `ended_parents`.
//!
//! Counts bind as `int4`, flags as `bool`, kinds as `text[]`, all else as text.
use super::{COLUMNS, InvalidDurableJobIdentifier, is_identifier};

const UNIT_COLUMNS: &str = "job_id, unit_id, unit_kind, state, payload, result, error_message, claim_owner_id, claim_token, claimed_until, attempt_count, created_at, updated_at, completed_at";

/// A job's columns come back named `job_` and a unit's `unit_` before the
/// column's own name. `renew`, `release`, `finish` and `park` change only the
/// live claim that both the owner and the token name.
pub struct DurableJobWorkUnitStatements {
    /// Adds queued units to a job, but none it already has: job, and a list of
    /// `{unit_id, unit_kind, payload}`.
    pub enqueue: String,
    /// Claims a unit of the job with the fewest claims, while the workflow and
    /// the job are both below their limits, and starts its job: owner, token,
    /// TTL, workflow limit, job limit, kinds, job or NULL, unit or NULL. It
    /// locks the job too, which rechecks its status, so that a claim never
    /// revives a job cancelled at the same moment.
    pub claim: String,
    /// Locks the unit `claim` would take if there were no limits, for the jobs of a
    /// native lane that wait: kinds, backoff base, backoff cap. It returns the job, the
    /// unit and the token of the claim of it that ran out, if one did.
    ///
    /// A job waits while it runs with a unit that was released and whose backoff, a
    /// whole job's, has not passed. `requeue_idle_parent` ends the wait, so what an
    /// incumbent or a stopping lane released is free at once, unless another unit of
    /// the job was still running.
    pub next: String,
    /// Job, unit, owner, TTL, token.
    pub renew: String,
    /// Requeues the unit with its attempt counted: job, unit, owner, token.
    /// Then `lock_parent` and `requeue_idle_parent`, each with the job.
    pub release: String,
    pub lock_parent: String,
    /// Returns the job it requeued, if no unit of it is running.
    pub requeue_idle_parent: String,
    /// Ends the unit: job, unit, owner, token, state, result, message. Then
    /// `lock_open_parent` with the job, and `update_parent` unless that finds
    /// the job already ended.
    pub finish: String,
    pub lock_open_parent: String,
    /// Job, progress, result (NULL keeps it), whether the job completed,
    /// whether it failed, message.
    pub update_parent: String,
    /// Counts the units of a job that have not ended: job. For a transaction that
    /// holds the job's row, as no unit can end until it does.
    pub open_units: String,
    /// What a job says once its last unit has ended, which gives up the claim it may
    /// have: job, progress, result (NULL keeps it), whether it completed.
    pub conclude_parent: String,
    /// The 50 oldest open jobs with no live claim and no unit that has not ended,
    /// which the incumbents find with a query for each: kinds, and the kinds that are
    /// also claimed whole. A job of these is listed only while it runs without a
    /// claim, as a queued one may not have been cut into units yet.
    pub ended_parents: String,
    /// Job, unit, owner, token, TTL, parked owner.
    pub park: String,
    /// Takes the oldest claim left so, even one whose time has passed: parked
    /// owner, owner, TTL, kinds.
    pub resume: String,
}

fn prefixed(columns: &str, alias: &str) -> String {
    columns
        .split(", ")
        .map(|column| format!("{alias}.{column} AS {alias}_{column}"))
        .collect::<Vec<_>>()
        .join(", ")
}

impl DurableJobWorkUnitStatements {
    pub fn new(jobs: &str, units: &str) -> Result<Self, InvalidDurableJobIdentifier> {
        if !is_identifier(jobs) {
            return Err(InvalidDurableJobIdentifier::JobsTable);
        }
        if !is_identifier(units) {
            return Err(InvalidDurableJobIdentifier::WorkUnitsTable);
        }
        let (job_columns, unit_columns) =
            (prefixed(COLUMNS, "job"), prefixed(UNIT_COLUMNS, "unit"));
        Ok(Self {
            enqueue: format!(
                "INSERT INTO {units} (job_id, unit_id, unit_kind, state, payload, created_at, updated_at)
                 SELECT $1, unit_id, unit_kind, 'queued', payload, now(), now()
                 FROM jsonb_to_recordset($2::jsonb) AS unit(unit_id text, unit_kind text, payload jsonb)
                 ON CONFLICT (job_id, unit_id) DO NOTHING"
            ),
            claim: format!(
                "WITH workflow_budget AS (
                   SELECT count(*)::integer AS active_claims FROM {units}
                   WHERE state = 'running' AND claimed_until > now()
                 ),
                 active_by_job AS (
                   SELECT job_id, count(*)::integer AS active_claims FROM {units}
                   WHERE state = 'running' AND claimed_until > now()
                   GROUP BY job_id
                 ),
                 oldest AS MATERIALIZED (
                   SELECT job.job_id, candidate.unit_id FROM (
                     SELECT job.job_id, job.created_at,
                       coalesce(active_job.active_claims, 0) AS active_claims
                     FROM {jobs} AS job
                     LEFT JOIN active_by_job AS active_job ON active_job.job_id = job.job_id
                     WHERE job.status IN ('queued', 'running')
                       AND ($6::text[] IS NULL OR job.job_kind = ANY($6::text[]))
                       AND ($7::text IS NULL OR job.job_id = $7)
                       AND coalesce(active_job.active_claims, 0) < $5
                     ORDER BY active_claims ASC, job.created_at ASC, job.job_id ASC
                   ) AS job
                   CROSS JOIN LATERAL (
                     SELECT open_unit.unit_id FROM {units} AS open_unit
                     WHERE open_unit.job_id = job.job_id
                       AND open_unit.state IN ('queued', 'running')
                       AND ($8::text IS NULL OR open_unit.unit_id = $8)
                       AND CASE open_unit.state WHEN 'queued' THEN true
                         ELSE open_unit.claimed_until <= now() END
                     ORDER BY open_unit.created_at ASC, open_unit.unit_id ASC
                     LIMIT 32
                   ) AS candidate
                   ORDER BY job.active_claims ASC, job.created_at ASC, job.job_id ASC
                   LIMIT 64
                 ),
                 claimable AS (
                   SELECT unit.job_id, unit.unit_id FROM oldest
                   JOIN {jobs} AS job ON job.job_id = oldest.job_id
                   JOIN {units} AS unit
                     ON unit.job_id = oldest.job_id AND unit.unit_id = oldest.unit_id
                   LEFT JOIN active_by_job AS active_job ON active_job.job_id = unit.job_id
                   CROSS JOIN workflow_budget
                   WHERE job.status IN ('queued', 'running')
                     AND ($6::text[] IS NULL OR job.job_kind = ANY($6::text[]))
                     AND ($7::text IS NULL OR job.job_id = $7)
                     AND ($8::text IS NULL OR unit.unit_id = $8)
                     AND CASE unit.state WHEN 'queued' THEN true
                       WHEN 'running' THEN unit.claimed_until <= now() ELSE false END
                     AND workflow_budget.active_claims < $4
                     AND coalesce(active_job.active_claims, 0) < $5
                   ORDER BY coalesce(active_job.active_claims, 0) ASC, job.created_at ASC,
                     unit.created_at ASC, unit.unit_id ASC
                   LIMIT 1 FOR UPDATE OF unit SKIP LOCKED FOR NO KEY UPDATE OF job
                 ),
                 claimed_unit AS (
                   UPDATE {units} AS unit
                   SET state = 'running', claim_owner_id = $1, claim_token = $2,
                       claimed_until = now() + ($3::text || ' milliseconds')::interval,
                       attempt_count = unit.attempt_count + 1, updated_at = now()
                   FROM claimable
                   WHERE unit.job_id = claimable.job_id AND unit.unit_id = claimable.unit_id
                   RETURNING unit.job_id, unit.unit_id, {unit_columns}
                 ),
                 parent_job AS (
                   UPDATE {jobs} AS job
                   SET status = 'running', started_at = COALESCE(job.started_at, now()),
                       updated_at = now()
                   FROM claimed_unit WHERE job.job_id = claimed_unit.job_id
                   RETURNING {job_columns}
                 )
                 SELECT * FROM parent_job
                 JOIN claimed_unit ON claimed_unit.job_id = parent_job.job_job_id"
            ),
            next: format!(
                "WITH active_by_job AS (
                   SELECT job_id, count(*)::integer AS active_claims FROM {units}
                   WHERE state = 'running' AND claimed_until > now()
                   GROUP BY job_id
                 ),
                 oldest AS MATERIALIZED (
                   SELECT job.job_id, candidate.unit_id FROM (
                     SELECT job.job_id, job.status, job.created_at,
                       coalesce(active_job.active_claims, 0) AS active_claims
                     FROM {jobs} AS job
                     LEFT JOIN active_by_job AS active_job ON active_job.job_id = job.job_id
                     WHERE job.status IN ('queued', 'running')
                       AND job.job_kind = ANY($1::text[])
                     ORDER BY active_claims ASC, job.created_at ASC, job.job_id ASC
                   ) AS job
                   CROSS JOIN LATERAL (
                     SELECT open_unit.unit_id FROM {units} AS open_unit
                     WHERE open_unit.job_id = job.job_id
                       AND open_unit.state IN ('queued', 'running')
                       AND CASE open_unit.state WHEN 'queued' THEN true
                         ELSE open_unit.claimed_until <= now() END
                       AND (job.status = 'queued' OR NOT EXISTS (
                         SELECT 1 FROM {units} AS waiting
                         WHERE waiting.job_id = job.job_id
                           AND waiting.state = 'queued' AND waiting.attempt_count > 0
                           AND waiting.updated_at > now() - (LEAST($3::numeric,
                             $2::numeric * power(2::numeric, LEAST(waiting.attempt_count - 1, 10))
                             )::integer::text || ' milliseconds')::interval
                       ))
                     ORDER BY open_unit.created_at ASC, open_unit.unit_id ASC
                     LIMIT 32
                   ) AS candidate
                   ORDER BY job.active_claims ASC, job.created_at ASC, job.job_id ASC
                   LIMIT 64
                 )
                 SELECT unit.job_id, unit.unit_id, unit.claim_token FROM oldest
                 JOIN {jobs} AS job ON job.job_id = oldest.job_id
                 JOIN {units} AS unit
                   ON unit.job_id = oldest.job_id AND unit.unit_id = oldest.unit_id
                 LEFT JOIN active_by_job AS active_job ON active_job.job_id = unit.job_id
                 WHERE job.status IN ('queued', 'running')
                   AND job.job_kind = ANY($1::text[])
                   AND CASE unit.state WHEN 'queued' THEN true
                     WHEN 'running' THEN unit.claimed_until <= now() ELSE false END
                 ORDER BY coalesce(active_job.active_claims, 0) ASC, job.created_at ASC,
                   unit.created_at ASC, unit.unit_id ASC
                 LIMIT 1 FOR UPDATE OF unit SKIP LOCKED"
            ),
            renew: format!(
                "UPDATE {units}
                 SET claimed_until = clock_timestamp() + ($4::text || ' milliseconds')::interval,
                     updated_at = clock_timestamp()
                 WHERE job_id = $1 AND unit_id = $2 AND claim_owner_id = $3 AND claim_token = $5
                   AND state = 'running' AND claimed_until > clock_timestamp()"
            ),
            release: format!(
                "UPDATE {units}
                 SET state = 'queued', claim_owner_id = NULL, claim_token = NULL,
                     claimed_until = NULL, updated_at = now()
                 WHERE job_id = $1 AND unit_id = $2 AND claim_owner_id = $3 AND claim_token = $4
                   AND state = 'running' AND claimed_until > now()"
            ),
            lock_parent: format!("SELECT job_id FROM {jobs} WHERE job_id = $1 FOR UPDATE"),
            requeue_idle_parent: format!(
                "UPDATE {jobs} AS job
                 SET status = 'queued', updated_at = now()
                 WHERE job.job_id = $1 AND job.status = 'running'
                   AND NOT EXISTS (
                     SELECT 1 FROM {units} AS unit
                     WHERE unit.job_id = job.job_id AND unit.state = 'running'
                       AND unit.claimed_until > now()
                   )
                 RETURNING {job_columns}"
            ),
            finish: format!(
                "WITH terminal_unit AS (
                   UPDATE {units}
                   SET state = $5, result = $6::jsonb, error_message = $7,
                       claim_owner_id = NULL, claim_token = NULL, claimed_until = NULL,
                       completed_at = now(), updated_at = now()
                   WHERE job_id = $1 AND unit_id = $2 AND claim_owner_id = $3 AND claim_token = $4
                     AND state = 'running' AND claimed_until > now()
                   RETURNING job_id
                 )
                 SELECT job_id FROM terminal_unit"
            ),
            lock_open_parent: format!(
                "SELECT job_id FROM {jobs} WHERE job_id = $1 AND status IN ('queued', 'running') FOR UPDATE"
            ),
            update_parent: format!(
                "UPDATE {jobs} AS job
                 SET status = CASE WHEN $5::boolean THEN 'failed'
                       WHEN $4::boolean THEN 'completed' ELSE 'running' END,
                     progress = $2::jsonb, result = COALESCE($3::jsonb, result),
                     error_message = CASE WHEN $5::boolean THEN $6::text
                       WHEN $4::boolean THEN NULL ELSE error_message END,
                     claimed_until = NULL,
                     completed_at = CASE WHEN $4::boolean OR $5::boolean THEN now()
                       ELSE completed_at END,
                     updated_at = now()
                 WHERE job.job_id = $1 AND job.status IN ('queued', 'running')
                 RETURNING {job_columns}"
            ),
            open_units: format!(
                "SELECT count(*)::integer AS count FROM {units}
                 WHERE job_id = $1 AND state NOT IN ('completed', 'failed', 'skipped')"
            ),
            conclude_parent: format!(
                "UPDATE {jobs} AS job
                 SET status = CASE WHEN $4::boolean THEN 'completed' ELSE 'running' END,
                     progress = $2::jsonb, result = COALESCE($3::jsonb, result),
                     error_message = CASE WHEN $4::boolean THEN NULL ELSE error_message END,
                     claim_owner_id = NULL, claimed_until = NULL,
                     completed_at = CASE WHEN $4::boolean THEN now() ELSE completed_at END,
                     updated_at = now()
                 WHERE job.job_id = $1 RETURNING {job_columns}"
            ),
            ended_parents: format!(
                "SELECT {job_columns} FROM {jobs} AS job
                 WHERE job.status IN ('queued', 'running') AND job.job_kind = ANY($1::text[])
                   AND (job.claimed_until IS NULL OR job.claimed_until <= now())
                   AND NOT (job.job_kind = ANY($2::text[])
                     AND (job.status = 'queued' OR job.claimed_until IS NOT NULL))
                   AND NOT EXISTS (
                     SELECT 1 FROM {units} AS unit
                     WHERE unit.job_id = job.job_id
                       AND unit.state NOT IN ('completed', 'failed', 'skipped')
                   )
                 ORDER BY job.created_at ASC, job.job_id ASC LIMIT 50"
            ),
            park: format!(
                "UPDATE {units}
                 SET claim_owner_id = $6,
                     claimed_until = now() + ($5::text || ' milliseconds')::interval,
                     updated_at = now()
                 WHERE job_id = $1 AND unit_id = $2 AND claim_owner_id = $3 AND claim_token = $4
                   AND state = 'running' AND claimed_until > now()"
            ),
            resume: format!(
                "WITH parked AS (
                   SELECT unit.job_id, unit.unit_id FROM {units} AS unit
                   JOIN {jobs} AS job ON job.job_id = unit.job_id
                   WHERE unit.claim_owner_id = $1 AND unit.state = 'running'
                     AND job.status IN ('queued', 'running') AND job.job_kind = ANY($4::text[])
                   ORDER BY unit.created_at ASC, unit.unit_id ASC
                   LIMIT 1 FOR UPDATE OF unit SKIP LOCKED
                 ),
                 resumed AS (
                   UPDATE {units} AS unit
                   SET claim_owner_id = $2,
                       claimed_until = now() + ($3::text || ' milliseconds')::interval,
                       updated_at = now()
                   FROM parked WHERE unit.job_id = parked.job_id AND unit.unit_id = parked.unit_id
                   RETURNING {unit_columns}
                 )
                 SELECT {job_columns}, resumed.* FROM resumed
                 JOIN {jobs} AS job ON job.job_id = resumed.unit_job_id"
            ),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::incumbent::*;
    use super::*;

    const JOBS: &str = "some_jobs";
    const WORK: &str = "some_work_units";

    fn stored(marker: &str, nth: usize) -> String {
        template(UNITS, marker, nth)
            .replace("${jobsTable}", JOBS)
            .replace("${workUnitsTable}", WORK)
            .replace("${prefixedJobColumns(\"job\")}", &prefixed(COLUMNS, "job"))
            .replace(
                "${prefixedWorkUnitColumns(\"unit\")}",
                &prefixed(UNIT_COLUMNS, "unit"),
            )
    }

    /// The names in one of the store's lists of columns.
    fn listed(list: &str) -> String {
        let names = UNITS.split(list).nth(1).unwrap().split(']').next().unwrap();
        names
            .split('"')
            .skip(1)
            .step_by(2)
            .collect::<Vec<_>>()
            .join(", ")
    }

    #[test]
    fn a_lane_runs_the_work_unit_store_s_own_statements() {
        assert_eq!(listed("const JOB_COLUMNS = ["), COLUMNS);
        assert_eq!(listed("const WORK_UNIT_COLUMNS = ["), UNIT_COLUMNS);
        let sql = DurableJobWorkUnitStatements::new(JOBS, WORK).unwrap();
        const CONCLUDE: &str = "reconcileTerminalParent: async (input) => {";
        for (ours, marker, nth) in [
            (&sql.enqueue, "enqueue: async (input) => {", 0),
            (&sql.claim, "claimNext: async (input) => {", 0),
            (&sql.renew, "renewClaim: async (input) => {", 0),
            (&sql.release, "releaseClaim: async (input) => {", 0),
            (&sql.lock_parent, "releaseClaim: async (input) => {", 1),
            (
                &sql.requeue_idle_parent,
                "releaseClaim: async (input) => {",
                2,
            ),
            (&sql.finish, "recordTerminal: async (input) => {", 0),
            (
                &sql.lock_open_parent,
                "recordTerminal: async (input) => {",
                1,
            ),
            (&sql.update_parent, "recordTerminal: async (input) => {", 2),
            (&sql.lock_open_parent, CONCLUDE, 0),
            (&sql.open_units, CONCLUDE, 1),
            (&sql.conclude_parent, CONCLUDE, 2),
        ] {
            assert_eq!(bare(ours), bare(&stored(marker, nth)), "{marker} {nth}");
        }
    }

    #[test]
    fn the_next_unit_is_the_one_the_store_would_claim() {
        let sql = DurableJobWorkUnitStatements::new(JOBS, WORK).unwrap();
        for same in [
            "job.status IN ('queued', 'running')",
            "CASE unit.state WHEN 'queued' THEN true WHEN 'running' THEN unit.claimed_until <= now()
             ELSE false END",
            "ORDER BY coalesce(active_job.active_claims, 0) ASC, job.created_at ASC,
             unit.created_at ASC, unit.unit_id ASC LIMIT 1 FOR UPDATE OF unit SKIP LOCKED",
            // Found once, whatever the plan, and only of the jobs that come first.
            "oldest AS MATERIALIZED ( SELECT job.job_id, candidate.unit_id FROM (",
            "LIMIT 32 ) AS candidate
             ORDER BY job.active_claims ASC, job.created_at ASC, job.job_id ASC LIMIT 64",
        ] {
            for statement in [&sql.next, &sql.claim] {
                assert!(bare(statement).contains(&bare(same)), "{statement}");
            }
        }
        // It only looks, so a claim that then finds no room has counted nothing.
        assert!(!sql.next.contains("UPDATE some"));
    }

    #[test]
    fn a_job_is_listed_as_ended_by_the_store_s_own_measure() {
        let sql = DurableJobWorkUnitStatements::new(JOBS, WORK).unwrap();
        let open = "state NOT IN ('completed', 'failed', 'skipped')";
        for statement in [&sql.open_units, &sql.ended_parents] {
            assert!(statement.contains(open), "{statement}");
        }
    }

    #[test]
    fn a_unit_s_claim_is_kept_between_passes_without_counting_an_attempt() {
        let sql = DurableJobWorkUnitStatements::new(JOBS, WORK).unwrap();
        for statement in [&sql.park, &sql.resume] {
            assert!(!statement.contains("attempt_count ="), "{statement}");
        }
        assert!(!sql.resume.contains("claimed_until >"));
        assert_eq!(
            DurableJobWorkUnitStatements::new(JOBS, "units; DROP").err(),
            Some(InvalidDurableJobIdentifier::WorkUnitsTable)
        );
        assert_eq!(
            DurableJobWorkUnitStatements::new("", WORK).err(),
            Some(InvalidDurableJobIdentifier::JobsTable)
        );
    }
}
