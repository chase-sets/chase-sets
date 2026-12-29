//! Work that a change leaves to the workers: `enqueue` of `createPostgresDurableJobStore`.

use crate::{Row, snapshot};
use chase_sets_event_store::{DbError, Param, Session, Type, column, now};
use chase_sets_platform_runtime::durable_job_event_notice;
use chase_sets_projection_runner::{js, postgres::row::node_row};
use serde_json::Value;

const CHANNEL: &str = "durable_job_events";
const NOTIFY: &str = "SELECT pg_notify($1, $2)";
/// What a job's caller, and whoever follows it, is told of it.
pub const TOLD: &str = "job_id, job_kind, status, progress, result, error_message, created_at, started_at, \
    completed_at, updated_at";

/// Where the jobs of one kind of work are, and what became of each.
pub struct Queue {
    pub jobs: &'static str,
    pub events: &'static str,
}

pub struct Job<'a> {
    pub id: &'a str,
    /// Which workers take it.
    pub kind: &'a str,
    /// What its caller knows it as.
    pub shown: &'a str,
    pub payload: &'a Value,
    pub progress: &'a Value,
    pub context: &'a Value,
}

impl Queue {
    fn insert(&self) -> String {
        format!(
            "INSERT INTO {} (job_id, job_kind, status, payload, progress, event_context, created_at, updated_at) \
             VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now()) \
             RETURNING {TOLD}",
            self.jobs
        )
    }

    fn append(&self) -> String {
        format!(
            "INSERT INTO {0} (job_id, sequence, event_name, snapshot, created_at) \
             SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now() FROM {0} WHERE job_id = $1 \
             RETURNING sequence",
            self.events
        )
    }

    /// Adds a job, in its caller's transaction. It answers the job as its caller sees it.
    pub async fn add(&self, session: &mut Session, job: Job<'_>) -> Result<Value, DbError> {
        let texts = [job.payload, job.progress, job.context].map(js::stringify);
        let of: [Param<'_>; 5] = [
            (&job.id, Type::TEXT),
            (&job.kind, Type::TEXT),
            (&texts[0], Type::TEXT),
            (&texts[1], Type::TEXT),
            (&texts[2], Type::TEXT),
        ];
        let rows = session.query(&self.insert(), &of).await?;
        self.tell(session, job.id, job.shown, &rows).await
    }

    /// Says what became of a job to whoever follows it, given the row that a statement left.
    pub async fn tell(
        &self,
        session: &mut Session,
        id: &str,
        shown: &str,
        rows: &[tokio_postgres::Row],
    ) -> Result<Value, DbError> {
        let row = node_row(rows.first().ok_or(DbError::Column)?);
        let mut row: Row = row.map_err(|_| DbError::Column)?;
        row.insert("job_kind".into(), shown.into());
        let told = snapshot(&row);
        let text = js::stringify(&told);
        let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&text, Type::TEXT)];
        let rows = session.query(&self.append(), &of).await?;
        let sequence: i32 = column(rows.first().ok_or(DbError::Column)?, 0)?;
        let notice = durable_job_event_notice("durable-job-store", id, sequence, &now());
        let notice = notice.ok_or(DbError::Column)?;
        let of: [Param<'_>; 2] = [(&CHANNEL, Type::TEXT), (&notice, Type::TEXT)];
        session.query(NOTIFY, &of).await?;
        Ok(told)
    }
}

/// `randomUUID`
///
/// # Panics
/// When the system has no source of randomness.
pub fn uuid() -> String {
    let mut bits = [0; 16];
    getrandom::fill(&mut bits).expect("a source of randomness");
    written(bits)
}

/// The text of 16 bytes, which says that they are random.
fn written(mut bits: [u8; 16]) -> String {
    bits[6] = bits[6] & 0x0f | 0x40;
    bits[8] = bits[8] & 0x3f | 0x80;
    let hex = |part: &[u8]| -> String { part.iter().map(|byte| format!("{byte:02x}")).collect() };
    let parts = [
        &bits[..4],
        &bits[4..6],
        &bits[6..8],
        &bits[8..10],
        &bits[10..],
    ];
    parts.map(hex).join("-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_random_id_says_that_it_is_one() {
        assert_eq!(written([0; 16]), "00000000-0000-4000-8000-000000000000");
        assert_eq!(written([255; 16]), "ffffffff-ffff-4fff-bfff-ffffffffffff");
        assert_ne!(uuid(), uuid());
    }
}
