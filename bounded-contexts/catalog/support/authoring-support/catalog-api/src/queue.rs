//! Leaves a change of many records to the workers: `enqueue` of `bulk-authoring-jobs.ts`, with what
//! it writes through `platform-runtime/durable-job-store.ts` and `durable-job-work-units.ts`.

use crate::{Stop, jobs, keys::Open};
use chase_sets_api_mounts::{Answer, Caller, Failed, rows::unread};
use chase_sets_event_store::{Param, Pool, Trace, Type, column, create_id, now};
use chase_sets_platform_runtime::durable_job_event_notice;
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Map, Value, json};

const JOB: &str = "INSERT INTO catalog_authoring_bulk_jobs (job_id, job_kind, status, payload, progress, event_context, created_at, updated_at) VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now()) RETURNING job_id, status, payload, progress, result, event_context, error_message, created_at, started_at, completed_at, updated_at";
const EVENT: &str = "INSERT INTO catalog_authoring_bulk_job_events (job_id, sequence, event_name, snapshot, created_at) SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now() FROM catalog_authoring_bulk_job_events WHERE job_id = $1 RETURNING sequence";
const NOTIFY: &str = "SELECT pg_notify('durable_job_events', $1)";
const UNITS: &str = "INSERT INTO catalog_authoring_bulk_work_units (job_id, unit_id, unit_kind, state, payload, created_at, updated_at) SELECT $1, id, $2, 'queued', jsonb_build_object('itemId', id), now(), now() FROM unnest($3::text[]) AS id ON CONFLICT (job_id, unit_id) DO NOTHING";

/// What a caller confirmed.
#[derive(Debug, PartialEq)]
pub struct Work {
    /// Which workers take it.
    pub kind: String,
    pub action: String,
    /// The records, each once. There is at least one.
    pub ids: Vec<String>,
    pub done: Done,
}

/// How the workers do it.
#[derive(Debug, PartialEq)]
pub enum Done {
    /// One worker changes all of them.
    Whole,
    /// So too, and this is the change.
    Edit(Value),
    /// Each item is a unit of work of its own.
    Each,
}

impl Work {
    fn payload(&self) -> Value {
        let mut payload = json!({ "kind": self.kind, "action": self.action });
        if self.done == Done::Each {
            payload["itemIds"] = json!(self.ids);
        } else {
            payload["selection"] = json!({ "mode": "ids", "ids": self.ids });
        }
        if let Done::Edit(operation) = &self.done {
            payload["operation"] = operation.clone();
        }
        payload
    }

    fn progress(&self) -> Value {
        json!({
            "phase": "queued",
            "completed": 0,
            "total": self.ids.len(),
            "currentName": null,
            "status": "queued",
        })
    }
}

/// The `EventStoreContext` a job keeps, for the events its worker appends.
fn context(caller: &Caller, trace: Option<&Trace>) -> Value {
    let trace = trace.into_iter().flat_map(|trace| {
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
        "tenantId": caller.tenant_id,
        "audit": {
            "performedByUserId": caller.user_id,
            "forAccountId": caller.account_id,
        },
        "trace": trace,
    })
}

/// Queues it and answers with the job. The job, its first event and its units are stored together.
pub async fn add(
    db: &Pool,
    caller: &Caller,
    trace: Option<&Trace>,
    work: &Work,
) -> Result<Answer, Stop> {
    let id = create_id("job");
    let kept = [work.payload(), work.progress(), context(caller, trace)];
    let kept = kept.map(|value| js::stringify(&value));
    // Dropped before its end, a transaction leaves nothing behind.
    let Open(mut db) = Open::begin(db).await?;
    let job: [Param<'_>; 5] = [
        (&id, Type::TEXT),
        (&work.kind, Type::TEXT),
        (&kept[0], Type::TEXT),
        (&kept[1], Type::TEXT),
        (&kept[2], Type::TEXT),
    ];
    let stored = db.query(JOB, &job).await?;
    let row = stored.first().and_then(|row| node_row(row).ok());
    let told = jobs::told(&row.ok_or_else(unread)?, caller)?.ok_or_else(unread)?;
    let snapshot = js::stringify(&told);
    let event: [Param<'_>; 2] = [(&id, Type::TEXT), (&snapshot, Type::TEXT)];
    let stored = db.query(EVENT, &event).await?;
    let sequence = column(stored.first().ok_or_else(unread)?, 0)?;
    let notice = durable_job_event_notice("durable-job-store", &id, sequence, &now());
    let notice = notice.ok_or_else(|| Failed("a job could not be announced".into()))?;
    db.query(NOTIFY, &[(&notice, Type::TEXT)]).await?;
    if work.done == Done::Each {
        let units: [Param<'_>; 3] = [
            (&id, Type::TEXT),
            (&work.kind, Type::TEXT),
            (&work.ids, Type::TEXT_ARRAY),
        ];
        db.execute(UNITS, &units).await?;
    }
    db.commit().await?;
    Ok(Answer::new(StatusCode::ACCEPTED, told))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_holds_what_its_worker_reads() {
        let work = |done| Work {
            kind: "k".into(),
            action: "a".into(),
            ids: vec!["1".into(), "2".into()],
            done,
        };
        let payload = |done| work(done).payload().to_string();
        assert_eq!(
            payload(Done::Whole),
            r#"{"kind":"k","action":"a","selection":{"mode":"ids","ids":["1","2"]}}"#
        );
        assert_eq!(
            payload(Done::Edit(json!({ "action": "a" }))),
            r#"{"kind":"k","action":"a","selection":{"mode":"ids","ids":["1","2"]},"operation":{"action":"a"}}"#
        );
        assert_eq!(
            payload(Done::Each),
            r#"{"kind":"k","action":"a","itemIds":["1","2"]}"#
        );
        assert_eq!(
            work(Done::Each).progress().to_string(),
            r#"{"phase":"queued","completed":0,"total":2,"currentName":null,"status":"queued"}"#
        );
    }

    #[test]
    fn a_job_keeps_who_asked_and_what_is_known_of_the_trace() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        assert_eq!(
            context(&caller, None).to_string(),
            r#"{"tenantId":"tnt_1","audit":{"performedByUserId":"usr_1","forAccountId":"acc_1"},"trace":{}}"#
        );
        let trace = Trace {
            trace_id: "1".into(),
            span_id: Some("2".into()),
            ..Trace::default()
        };
        let told = context(&caller, Some(&trace));
        assert_eq!(told["trace"], json!({ "traceId": "1", "spanId": "2" }));
    }
}
