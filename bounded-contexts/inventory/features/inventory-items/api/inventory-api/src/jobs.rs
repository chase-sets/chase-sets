//! Work that a change leaves to the import jobs: `enqueue` of `durable-job-store.ts` and of
//! `durable-job-work-units.ts`, in the transaction of the change.

use crate::{
    Row,
    import_stock::read,
    mutations::{Stop, text as bind},
};
use chase_sets_api_mounts::rows;
use chase_sets_event_store::{Context, DbError, Session, column, now};
use chase_sets_platform_runtime::{DURABLE_JOB_STORE_SOURCE, durable_job_event_notice};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

pub const ADD: &str = "INSERT INTO inventory_import_batch_jobs \
        (job_id, job_kind, status, payload, progress, event_context, created_at, updated_at) \
    VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now()) \
    RETURNING job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, \
        claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at";
pub const SAY: &str = "INSERT INTO inventory_import_batch_job_events \
        (job_id, sequence, event_name, snapshot, created_at) \
    SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now() \
    FROM inventory_import_batch_job_events WHERE job_id = $1 \
    RETURNING sequence";
const NOTIFY: &str = "SELECT pg_notify('durable_job_events', $1)";
pub const SHARE: &str = "INSERT INTO inventory_import_batch_work_units \
        (job_id, unit_id, unit_kind, state, payload, created_at, updated_at) \
    SELECT $1, unit_id, unit_kind, 'queued', payload, now(), now() \
    FROM jsonb_to_recordset($2::jsonb) AS unit(unit_id text, unit_kind text, payload jsonb) \
    ON CONFLICT (job_id, unit_id) DO NOTHING";

pub struct Job<'a> {
    pub id: &'a str,
    /// Which workers take it.
    pub kind: &'a str,
    pub payload: &'a Value,
    pub progress: &'a Value,
}

/// Adds a job and says so to whoever follows it. It answers all that is kept of it, which only
/// [`snapshot`] makes fit to be told.
pub async fn add(session: &mut Session, context: &Context, job: Job<'_>) -> Result<Value, Stop> {
    let texts = [job.payload, job.progress, &kept(context)].map(js::stringify);
    let binds = [
        bind(&job.id),
        bind(&job.kind),
        bind(&texts[0]),
        bind(&texts[1]),
        bind(&texts[2]),
    ];
    let added = read(session, ADD, &binds).await?.pop();
    let added = record(added.ok_or_else(rows::unread)?);
    let told = js::stringify(&snapshot(&added));
    let said = session.query(SAY, &[bind(&job.id), bind(&told)]).await?;
    let sequence: i32 = column(said.first().ok_or(DbError::Column)?, 0)?;
    let notice = durable_job_event_notice(DURABLE_JOB_STORE_SOURCE, job.id, sequence, &now());
    let notice = notice.ok_or(DbError::Column)?;
    session.query(NOTIFY, &[bind(&notice)]).await?;
    Ok(added)
}

/// Shares a job out in units, each with its `unit_id`, `unit_kind` and `payload`.
pub async fn share(session: &mut Session, job: &str, units: &Value) -> Result<(), Stop> {
    let units = js::stringify(units);
    session.execute(SHARE, &[bind(&job), bind(&units)]).await?;
    Ok(())
}

/// The `EventStoreContext` that a job keeps, for the events its worker appends.
fn kept(context: &Context) -> Value {
    let trace = context.trace.iter().flat_map(|trace| {
        [
            ("traceId", Some(&trace.trace_id)),
            ("spanId", trace.span_id.as_ref()),
            ("parentSpanId", trace.parent_span_id.as_ref()),
            ("traceState", trace.trace_state.as_ref()),
        ]
    });
    let trace: Map<String, Value> = trace
        .filter_map(|(name, value)| Some((name.to_owned(), value?.as_str().into())))
        .collect();
    json!({
        "tenantId": context.tenant_id,
        "audit": {
            "performedByUserId": context.performed_by_user_id,
            "forAccountId": context.for_account_id,
        },
        "trace": trace,
    })
}

/// `mapJobRow`
fn record(mut row: Row) -> Value {
    let mut take = |column| row.remove(column).unwrap_or_default();
    json!({
        "jobId": take("job_id"),
        "jobKind": take("job_kind"),
        "status": take("status"),
        "payload": take("payload"),
        "progress": take("progress"),
        "result": take("result"),
        "errorMessage": take("error_message"),
        "eventContext": take("event_context"),
        "claimOwnerId": take("claim_owner_id"),
        "claimedUntil": take("claimed_until"),
        "attemptCount": take("attempt_count"),
        "nextEligibleAt": take("next_eligible_at"),
        "createdAt": take("created_at"),
        "startedAt": take("started_at"),
        "completedAt": take("completed_at"),
        "updatedAt": take("updated_at"),
    })
}

/// `toDurableJobPublicSnapshot`: a job as its caller sees it.
pub fn snapshot(job: &Value) -> Value {
    const TOLD: [&str; 10] = [
        "jobId",
        "jobKind",
        "status",
        "progress",
        "result",
        "errorMessage",
        "createdAt",
        "startedAt",
        "completedAt",
        "updatedAt",
    ];
    let told = TOLD.map(|name| (name.to_owned(), job[name].clone()));
    Value::Object(told.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Trace;

    #[test]
    fn a_caller_sees_neither_what_a_job_is_made_of_nor_whose_it_is() {
        let row = json!({
            "job_id": "job_1", "job_kind": "commit", "status": "queued", "payload": { "accountId": "acc_1" },
            "progress": { "total": 1 }, "result": null, "error_message": null, "event_context": { "tenantId": "tnt_1" },
            "claim_owner_id": null, "claimed_until": null, "attempt_count": 0, "next_eligible_at": "2026-12-01T00:00:00.000Z",
            "created_at": "2026-12-01T00:00:00.000Z", "started_at": null, "completed_at": null,
            "updated_at": "2026-12-01T00:00:00.000Z",
        });
        let Value::Object(row) = row else { panic!() };
        let kept = record(row);
        assert_eq!(kept["attemptCount"], 0);
        assert_eq!(kept["payload"]["accountId"], "acc_1");
        let told = snapshot(&kept);
        assert_eq!(
            js::stringify(&told),
            r#"{"jobId":"job_1","jobKind":"commit","status":"queued","progress":{"total":1},"result":null,"errorMessage":null,"createdAt":"2026-12-01T00:00:00.000Z","startedAt":null,"completedAt":null,"updatedAt":"2026-12-01T00:00:00.000Z"}"#
        );
    }

    #[test]
    fn a_job_keeps_who_asked_and_the_trace_of_the_request() {
        let trace = Trace {
            trace_id: "t".into(),
            span_id: Some("s".into()),
            ..Trace::default()
        };
        let context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: Some(trace),
        };
        let audit = json!({ "performedByUserId": "usr_1", "forAccountId": "acc_1" });
        let trace = json!({ "traceId": "t", "spanId": "s" });
        assert_eq!(
            kept(&context),
            json!({ "tenantId": "tnt_1", "audit": audit, "trace": trace })
        );
    }
}
