//! Imports from providers and the syncs that asked for them, as whoever asked for one is told of it.
//! `source-observation-integration-job-runtime.ts`, `source-observation-catalog-sync-run-runtime.ts`
//! and `source-observation-job-serialization.ts`.

use crate::{jobs, table::Row};
use catalog_source_observation_run_status::{
    linked_run::RunOwner,
    public_run::{
        ChildSnapshot, PUBLIC_RUN_SQL, PublicRunError, PublicRunQuery, PublicRunRead, PublicRunRow,
        project_public_job, read_public_run,
    },
};
use chase_sets_api_mounts::{
    Answer, Call, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde::Deserialize;
use serde_json::{Value, json};

pub const ACTIVE: &str = "/api/catalog/source-observations/integration-jobs/active";
pub const ONE: &str = "/api/catalog/source-observations/integration-jobs/{jobId}";
pub const EVENTS: &str = "/api/catalog/source-observations/integration-jobs/{jobId}/events";
pub const RUN: &str = "/api/catalog/source-observations/catalog-sync-scope/runs/{syncRunId}";

pub const NOT_FOUND: &str = "Integration job was not found.";
pub const RUN_NOT_FOUND: &str = "Catalog sync run was not found.";

/// What a job is told from. A claim ends by the database's clock, to the millisecond that a caller
/// could read of it.
macro_rules! told_columns {
    () => {
        "job_id, job_kind, status, payload, progress, result, event_context, error_message, created_at, started_at, completed_at, updated_at, COALESCE(date_trunc('milliseconds', claimed_until) <= date_trunc('milliseconds', clock_timestamp()), true) AS is_unclaimed"
    };
}
pub(crate) use told_columns;

/// The table holds the syncs of scopes too, which are no imports.
const VISIBLE: [&str; 4] = [
    "import",
    "reapply",
    "extension-set-names",
    "extension-sealed-products",
];
const READ: &str = concat!(
    "SELECT ",
    told_columns!(),
    " FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1 AND job_kind = ANY($2::text[])"
);
const OPEN: &str = concat!(
    "SELECT ",
    told_columns!(),
    " FROM catalog_source_observation_integration_durable_jobs WHERE status IN ('queued', 'running') AND job_kind = ANY($1::text[]) AND event_context->>'tenantId' = $2 AND event_context->'audit'->>'forAccountId' = $3 AND event_context->'audit'->>'performedByUserId' = $4 ORDER BY created_at ASC, job_id ASC LIMIT 51"
);
/// How many of them are told. One more is read, to say whether that is all.
const MOST: usize = 50;
const RECENT: &str = concat!(
    "SELECT ",
    told_columns!(),
    " FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = ANY($1::text[]) AND event_context->>'tenantId' = $2 AND event_context->'audit'->>'forAccountId' = $3 AND event_context->'audit'->>'performedByUserId' = $4 ORDER BY updated_at DESC, created_at DESC, job_id ASC LIMIT 50"
);
const JOB_EVENTS: &str = chase_sets_api_mounts::job_events!(
    "catalog_source_observation_integration_durable_jobs",
    "catalog_source_observation_integration_job_events"
);

fn unread<E>(_: E) -> Failed {
    rows::unread()
}

fn owner(caller: &Caller) -> RunOwner<'_> {
    RunOwner::from_admitted_context(&caller.tenant_id, &caller.account_id, &caller.user_id)
}

/// A job as its caller sees it, when it is theirs. `row` holds the columns of `told_columns`.
pub fn told(row: &Row, caller: &Caller) -> Result<Option<Value>, Failed> {
    let snapshot = ChildSnapshot {
        record: json!({
            "jobId": row["job_id"],
            "status": row["status"],
            "payload": row["payload"],
            "progress": row["progress"],
            "result": row["result"],
            "eventContext": row["event_context"],
            "errorMessage": row["error_message"],
            "createdAt": row["created_at"],
            "startedAt": row["started_at"],
            "completedAt": row["completed_at"],
            "updatedAt": row["updated_at"],
        }),
        lease_expired: row["is_unclaimed"].as_bool().ok_or_else(rows::unread)?,
    };
    project_public_job(snapshot, &owner(caller)).map_err(unread)
}

/// The same of a job that was just queued, which nobody has claimed.
pub fn queued(row: &Row, caller: &Caller) -> Result<Option<Value>, Failed> {
    let mut row = row.clone();
    row.insert("is_unclaimed".into(), true.into());
    told(&row, caller)
}

pub async fn one(db: Pool, id: String, caller: Caller) -> Result<Option<Value>, Failed> {
    let rows = rows::all(&db, READ, &[Bind::Text(&id), Bind::Texts(&VISIBLE)]).await?;
    rows.first().map_or(Ok(None), |row| told(row, &caller))
}

fn theirs<'a>(kinds: &'a [&'a str], caller: &'a Caller) -> [Bind<'a>; 4] {
    [
        Bind::Texts(kinds),
        Bind::Text(&caller.tenant_id),
        Bind::Text(&caller.account_id),
        Bind::Text(&caller.user_id),
    ]
}

/// The first jobs of these kinds that the caller has open, the oldest first, and whether there are
/// more.
async fn open(db: &Pool, kinds: &[&str], caller: &Caller) -> Result<(Vec<Value>, bool), Failed> {
    let rows = rows::all(db, OPEN, &theirs(kinds, caller)).await?;
    let mut items = Vec::new();
    for row in rows.iter().take(MOST) {
        items.extend(told(row, caller)?);
    }
    Ok((items, rows.len() > MOST))
}

/// The caller's jobs that wait or go on: those that import, or those that have observations promoted
/// once more.
pub async fn under_way(db: &Pool, kind: &str, caller: &Caller) -> Result<Vec<Value>, Failed> {
    let (mut jobs, _) = open(db, &[kind], caller).await?;
    jobs.retain(|job| job["operatorStatus"] == "queued" || job["operatorStatus"] == "running");
    Ok(jobs)
}

/// The caller's imports that are under way, the oldest first.
pub async fn active(db: &Pool, caller: &Caller) -> Result<Value, Failed> {
    let (items, has_more) = open(db, &VISIBLE, caller).await?;
    let completeness = if has_more { "incomplete" } else { "complete" };
    Ok(json!({
        "items": items,
        "total": items.len(),
        "count": items.len(),
        "completeness": completeness,
    }))
}

/// The caller's last imports, whatever became of them, the one that changed last first.
pub async fn recent(db: &Pool, caller: &Caller) -> Result<Vec<Value>, Failed> {
    let binds = theirs(&VISIBLE, caller);
    let rows = rows::all(db, RECENT, &binds).await?;
    let told = rows.iter().map(|row| told(row, caller));
    Ok(told
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .flatten()
        .collect())
}

/// Where an import of the caller's stands, as it goes on.
pub async fn watched(db: &Pool, call: Call) -> Result<Answer, Failed> {
    jobs::follow(db, call, JOB_EVENTS, NOT_FOUND, one).await
}

struct Stored<'a>(&'a Pool);

impl PublicRunRead for Stored<'_> {
    type Error = Failed;

    async fn public_run(
        &mut self,
        query: PublicRunQuery<'_>,
    ) -> Result<Option<PublicRunRow>, Failed> {
        let binds = query.bindings().map(Bind::Text);
        let mut rows = rows::all(self.0, PUBLIC_RUN_SQL, &binds).await?;
        let row = rows
            .pop()
            .map(|row| PublicRunRow::deserialize(Value::Object(row)));
        row.transpose().map_err(unread)
    }
}

/// `getCatalogSyncRun`: the sync of a scope, with the import each of its providers got.
pub async fn run(db: &Pool, id: &str, caller: &Caller) -> Result<Option<Value>, Failed> {
    let told = read_public_run(&mut Stored(db), id, owner(caller)).await;
    told.map_err(|error| match error {
        PublicRunError::Storage(failed) => failed,
        PublicRunError::InvalidRequest | PublicRunError::InvalidSnapshot => rows::unread(),
    })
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
            "job_id": "job_1", "job_kind": "import", "status": "running",
            "payload": { "action": "import", "scope": { "provider": " tcgdex ", "setId": " " } },
            "progress": {
                "phase": "processing", "completed": 1, "total": 2, "currentName": null,
                "status": null,
            },
            "result": { "failed": 1 },
            "event_context": {
                "tenantId": "tnt_1",
                "audit": { "forAccountId": "acc_1", "performedByUserId": "usr_1" },
            },
            "error_message": null, "created_at": "a", "started_at": "b", "completed_at": null,
            "updated_at": "c", "is_unclaimed": false,
        });
        for (name, value) in values.as_object().unwrap() {
            row[name] = value.clone();
        }
        row.as_object().unwrap().clone()
    }

    #[test]
    fn an_import_is_told_to_the_one_who_asked_for_it() {
        let of = |values| told(&row(values), &caller()).unwrap();
        let job = of(json!({})).unwrap();
        assert_eq!(job["scope"], json!({ "provider": "tcgdex" }));
        assert_eq!(job["syncRunId"], Value::Null);
        // A job that goes on has a result as well: what it has done so far.
        assert_eq!(job["result"], json!({ "failed": 1 }));
        for (values, told) in [
            (json!({}), "running"),
            (json!({ "is_unclaimed": true }), "stale"),
            (json!({ "status": "completed" }), "partial"),
            (
                json!({ "status": "completed", "result": null }),
                "completed",
            ),
            (
                json!({ "status": "failed", "error_message": "No." }),
                "failed",
            ),
        ] {
            assert_eq!(
                of(values.clone()).unwrap()["operatorStatus"],
                told,
                "{values}"
            );
        }
        for name in ["forAccountId", "performedByUserId"] {
            let mut context = row(json!({}))["event_context"].clone();
            context["audit"][name] = "another".into();
            assert_eq!(of(json!({ "event_context": context })), None, "{name}");
        }
        let text = row(json!({}))["event_context"].to_string();
        assert!(of(json!({ "event_context": text })).is_some());
    }

    #[test]
    fn an_import_that_cannot_be_read_fails_the_answer() {
        for values in [
            json!({ "payload": null }),
            json!({ "progress": "{" }),
            json!({ "is_unclaimed": null }),
        ] {
            assert!(told(&row(values.clone()), &caller()).is_err(), "{values}");
        }
    }
}
