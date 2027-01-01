//! Leaves a change of many records to the workers: `enqueue` of `bulk-authoring-jobs.ts`, with what
//! it writes through `platform-runtime/durable-job-store.ts` and `durable-job-work-units.ts`.

use crate::{Stop, jobs, keys::Open, table::Row};
use chase_sets_api_mounts::{Answer, Caller, Failed, rows::unread};
use chase_sets_event_store::{
    self as store, Param, Pool, Session, Trace, Type, column, create_id, now,
};
use chase_sets_platform_runtime::durable_job_event_notice;
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The events of one family of jobs, and who listens to them.
pub struct Events {
    pub event: &'static str,
    pub notify: &'static str,
}

macro_rules! events {
    ($events:literal, $channel:literal) => {
        $crate::queue::Events {
            event: concat!("INSERT INTO ", $events, " (job_id, sequence, event_name, snapshot, created_at) SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now() FROM ", $events, " WHERE job_id = $1 RETURNING sequence"),
            notify: concat!("SELECT pg_notify('", $channel, "', $1)"),
        }
    };
}
pub(crate) use events;

impl Events {
    /// Tells whoever follows a job where it stands, on the transaction that changed it.
    pub async fn add(&self, db: &mut Session, id: &str, told: &Value) -> Result<(), Stop> {
        let snapshot = js::stringify(told);
        let event: [Param<'_>; 2] = [(&id, Type::TEXT), (&snapshot, Type::TEXT)];
        let stored = db.query(self.event, &event).await?;
        let sequence = column(stored.first().ok_or_else(unread)?, 0)?;
        let notice = durable_job_event_notice("durable-job-store", id, sequence, &now());
        let notice = notice.ok_or_else(|| Failed("a job could not be announced".into()))?;
        db.query(self.notify, &[(&notice, Type::TEXT)]).await?;
        Ok(())
    }
}

/// The tables of one family of jobs, and how its callers see a job of theirs.
pub struct Lane {
    job: &'static str,
    events: Events,
    units: &'static str,
    /// What the progress of a job that waits says beside its phase.
    status: Option<&'static str>,
    told: fn(&Row, &Caller) -> Result<Option<Value>, Failed>,
}

macro_rules! lane {
    ($jobs:literal, $events:literal, $units:literal, $channel:literal, $status:expr, $told:expr) => {
        $crate::queue::Lane::new(
            concat!("INSERT INTO ", $jobs, " (job_id, job_kind, status, payload, progress, event_context, created_at, updated_at) VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now()) RETURNING job_id, job_kind, status, payload, progress, result, event_context, error_message, created_at, started_at, completed_at, updated_at"),
            $crate::queue::events!($events, $channel),
            concat!("INSERT INTO ", $units, " (job_id, unit_id, unit_kind, state, payload, created_at, updated_at) SELECT $1, id, $2, 'queued', $4::jsonb || jsonb_build_object($5::text, id), now(), now() FROM unnest($3::text[]) AS id ON CONFLICT (job_id, unit_id) DO NOTHING"),
            $status,
            $told,
        )
    };
}
pub(crate) use lane;

const AUTHORING: Lane = lane!(
    "catalog_authoring_bulk_jobs",
    "catalog_authoring_bulk_job_events",
    "catalog_authoring_bulk_work_units",
    "durable_job_events",
    Some("queued"),
    jobs::told
);

/// A job as it is stored.
pub struct Queued<'a> {
    pub kind: &'a str,
    pub payload: Value,
    /// How many records it is about.
    pub total: usize,
    /// One for each kind of unit it has.
    pub units: Vec<Units<'a>>,
}

/// The work of a job, a unit for each record.
pub struct Units<'a> {
    pub ids: &'a [String],
    /// What a unit's payload calls the id.
    pub member: &'static str,
    /// What else it says.
    pub rest: Value,
}

impl Lane {
    pub const fn new(
        job: &'static str,
        events: Events,
        units: &'static str,
        status: Option<&'static str>,
        told: fn(&Row, &Caller) -> Result<Option<Value>, Failed>,
    ) -> Self {
        Self {
            job,
            events,
            units,
            status,
            told,
        }
    }

    /// Queues a job and answers with it. The job, its first event and its units are stored together.
    pub async fn add(
        &self,
        db: &Pool,
        caller: &Caller,
        trace: Option<&Trace>,
        queued: &Queued<'_>,
    ) -> Result<Value, Stop> {
        // Dropped before its end, a transaction leaves nothing behind.
        let Open(mut db) = Open::begin(db).await?;
        let told = self.add_in(&mut db, caller, trace, queued).await?;
        db.commit().await?;
        Ok(told)
    }

    /// The same in the transaction that `db` has open.
    pub async fn add_in(
        &self,
        db: &mut Session,
        caller: &Caller,
        trace: Option<&Trace>,
        queued: &Queued<'_>,
    ) -> Result<Value, Stop> {
        let id = create_id("job");
        let progress = json!({
            "phase": "queued",
            "completed": 0,
            "total": queued.total,
            "currentName": null,
            "status": self.status,
        });
        let kept = [
            js::stringify(&queued.payload),
            js::stringify(&progress),
            js::stringify(&context(caller, trace)),
        ];
        let job: [Param<'_>; 5] = [
            (&id, Type::TEXT),
            (&queued.kind, Type::TEXT),
            (&kept[0], Type::TEXT),
            (&kept[1], Type::TEXT),
            (&kept[2], Type::TEXT),
        ];
        let stored = db.query(self.job, &job).await?;
        let told = self.announced(db, &id, &stored, caller).await?;
        let told = told.ok_or_else(unread)?;
        for units in queued.units.iter().filter(|units| !units.ids.is_empty()) {
            let rest = js::stringify(&units.rest);
            let units: [Param<'_>; 5] = [
                (&id, Type::TEXT),
                (&queued.kind, Type::TEXT),
                (&units.ids, Type::TEXT_ARRAY),
                (&rest, Type::TEXT),
                (&units.member, Type::TEXT),
            ];
            db.execute(self.units, &units).await?;
        }
        Ok(told)
    }

    /// Tells whoever follows a job what a statement has just made of it, on the transaction that
    /// changed it. None where the statement changed nothing.
    pub async fn announced(
        &self,
        db: &mut Session,
        id: &str,
        changed: &[store::Row],
        caller: &Caller,
    ) -> Result<Option<Value>, Stop> {
        let Some(row) = changed.first() else {
            return Ok(None);
        };
        let row = node_row(row).map_err(|_| unread())?;
        let told = (self.told)(&row, caller)?.ok_or_else(unread)?;
        self.events.add(db, id, &told).await?;
        Ok(Some(told))
    }
}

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
}

/// The `EventStoreContext` a job keeps, for the events its worker appends.
pub fn context(caller: &Caller, trace: Option<&Trace>) -> Value {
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

/// Leaves what a caller confirmed to the workers.
pub async fn add(
    db: &Pool,
    caller: &Caller,
    trace: Option<&Trace>,
    work: &Work,
) -> Result<Answer, Stop> {
    let units = (work.done == Done::Each).then(|| Units {
        ids: &work.ids,
        member: "itemId",
        rest: json!({}),
    });
    let queued = Queued {
        kind: &work.kind,
        payload: work.payload(),
        total: work.ids.len(),
        units: units.into_iter().collect(),
    };
    let told = AUTHORING.add(db, caller, trace, &queued).await?;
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
