//! What a caller's own changes of many records have come to. `bulk-authoring-jobs.ts` and
//! `platform-runtime/durable-job-store.ts`.

use crate::table::Row;
use chase_sets_api_mounts::{
    Answer, Call, Caller, Failed, job_events,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::borrow::Cow;

pub const ACTIVE: &str = "/api/catalog/bulk-authoring-jobs/active";
pub const ONE: &str = "/api/catalog/bulk-authoring-jobs/{jobId}";
pub const EVENTS: &str = "/api/catalog/bulk-authoring-jobs/{jobId}/events";
pub const NOT_FOUND: &str = "Catalog authoring bulk job not found.";

const SELECT: &str = "SELECT job_id, status, payload, progress, result, event_context, error_message, created_at, started_at, completed_at, updated_at FROM catalog_authoring_bulk_jobs";

/// A column of JSON. One that holds a text holds JSON in it.
pub fn read(value: &Value) -> Result<Cow<'_, Value>, Failed> {
    let Value::String(text) = value else {
        return Ok(Cow::Borrowed(value));
    };
    let read = serde_json::from_str(text).map_err(|_| rows::unread())?;
    Ok(Cow::Owned(read))
}

/// Whether what a job keeps of whoever asked for it names this caller.
pub fn is_theirs(context: &Value, caller: &Caller) -> bool {
    let audit = &context["audit"];
    context["tenantId"] == caller.tenant_id
        && audit["forAccountId"] == caller.account_id
        && audit["performedByUserId"] == caller.user_id
}

/// A job as its caller sees it, when it is theirs.
pub fn told(row: &Row, caller: &Caller) -> Result<Option<Value>, Failed> {
    let (payload, progress) = (read(&row["payload"])?, read(&row["progress"])?);
    let (result, context) = (read(&row["result"])?, read(&row["event_context"])?);
    if !is_theirs(&context, caller) {
        return Ok(None);
    }
    if payload.is_null() {
        return Err(rows::unread());
    }
    let mut job = Map::new();
    job.insert("jobId".into(), row["job_id"].clone());
    for name in ["kind", "action"] {
        if let Some(value) = payload.get(name) {
            job.insert(name.into(), value.clone());
        }
    }
    // Only a job that ended has a result.
    let is_open = row["status"] == "queued" || row["status"] == "running";
    let result = if is_open {
        Value::Null
    } else {
        result.into_owned()
    };
    for (name, value) in [
        ("status", row["status"].clone()),
        ("progress", progress.into_owned()),
        ("result", result),
        ("errorMessage", row["error_message"].clone()),
        ("createdAt", row["created_at"].clone()),
        ("startedAt", row["started_at"].clone()),
        ("completedAt", row["completed_at"].clone()),
        ("updatedAt", row["updated_at"].clone()),
    ] {
        job.insert(name.into(), value);
    }
    Ok(Some(job.into()))
}

/// Of the fifty oldest jobs that are not done, whosever they are, the caller's.
pub async fn active(db: &Pool, caller: &Caller) -> Result<Value, Failed> {
    let sql =
        format!("{SELECT} WHERE status IN ('queued', 'running') ORDER BY created_at ASC LIMIT 50");
    let rows = rows::all(db, &sql, &[]).await?;
    let mut items = Vec::new();
    for row in &rows {
        items.extend(told(row, caller)?);
    }
    Ok(json!({ "items": items, "total": items.len(), "count": items.len() }))
}

pub async fn one(db: Pool, id: String, caller: Caller) -> Result<Option<Value>, Failed> {
    let sql = format!("{SELECT} WHERE job_id = $1");
    let rows = rows::all(&db, &sql, &[Bind::Text(&id)]).await?;
    rows.first().map_or(Ok(None), |row| told(row, &caller))
}

const JOB_EVENTS: &str = chase_sets_api_mounts::job_events!(
    "catalog_authoring_bulk_jobs",
    "catalog_authoring_bulk_job_events"
);

/// Where a job of the caller's stands, as it goes on.
pub async fn watched(db: &Pool, call: Call) -> Result<Answer, Failed> {
    follow(db, call, JOB_EVENTS, NOT_FOUND, one).await
}

/// The same of any job whose events are kept so. `one` finds where it stands, for its caller alone.
pub async fn follow<M>(
    db: &Pool,
    call: Call,
    events: &'static str,
    missing: &str,
    one: fn(Pool, String, Caller) -> M,
) -> Result<Answer, Failed>
where
    M: Future<Output = Result<Option<Value>, Failed>> + Send + 'static,
{
    let of = (
        db.clone(),
        call.params.get("jobId").to_owned(),
        call.signed_in()?.clone(),
    );
    let key = format!("account:{}:user:{}", of.2.account_id, of.2.user_id);
    let id = of.1.clone();
    let now = move || {
        let (db, id, caller) = of.clone();
        one(db, id, caller)
    };
    if now().await?.is_none() {
        return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", missing));
    }
    let job = job_events::Stored::new(db, events, &id, now);
    Ok(Answer::feed(job_events::feed(&call, key, job)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caller() -> Caller {
        Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: vec![],
        }
    }

    fn row(values: Value) -> Row {
        let mut row = json!({
            "job_id": "job_1", "status": "running", "payload": { "kind": "a", "action": "b" },
            "progress": { "phase": "running" }, "result": { "total": 1 },
            "event_context": {
                "tenantId": "tnt_1",
                "audit": { "forAccountId": "acc_1", "performedByUserId": "usr_1" }
            },
            "error_message": null, "created_at": "a", "started_at": null, "completed_at": null,
            "updated_at": "b",
        });
        for (name, value) in values.as_object().unwrap() {
            row[name] = value.clone();
        }
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_job_is_told_to_the_one_who_asked_for_it_and_its_result_when_it_ended() {
        let of = |values| told(&row(values), &caller());
        let open = of(json!({})).unwrap().unwrap();
        assert_eq!(
            open.to_string(),
            r#"{"jobId":"job_1","kind":"a","action":"b","status":"running","progress":{"phase":"running"},"result":null,"errorMessage":null,"createdAt":"a","startedAt":null,"completedAt":null,"updatedAt":"b"}"#
        );
        let ended = json!({ "status": "failed", "payload": "{\"action\":\"b\"}" });
        let ended = of(ended).unwrap().unwrap();
        assert_eq!(ended["result"], json!({ "total": 1 }));
        assert!(ended.get("kind").is_none());
        for (name, value) in [
            ("tenantId", json!("tnt_2")),
            (
                "audit",
                json!({ "forAccountId": "acc_2", "performedByUserId": "usr_1" }),
            ),
            (
                "audit",
                json!({ "forAccountId": "acc_1", "performedByUserId": "usr_2" }),
            ),
            ("audit", Value::Null),
        ] {
            let mut context = row(json!({}))["event_context"].clone();
            context[name] = value;
            assert_eq!(of(json!({ "event_context": context })), Ok(None), "{name}");
        }
        assert_eq!(
            of(json!({ "event_context": null, "payload": null })),
            Ok(None)
        );
    }

    #[test]
    fn a_job_that_cannot_be_read_fails_the_answer() {
        assert!(told(&row(json!({ "payload": null })), &caller()).is_err());
        let anyone_s = json!({ "progress": "{", "event_context": null });
        assert!(told(&row(anyone_s), &caller()).is_err());
    }
}
