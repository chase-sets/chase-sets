use std::{
    future::{Future, ready},
    io::{self, Read, Write},
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_control_plane_readiness::overview::read::{
    JobScope, StoredJob,
    job_source::{IntegrationJobReads, Row},
};
use chase_sets_platform_runtime::{DurableJobReadBindings, DurableJobReadConnection};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    active: bool,
    job_id: Option<String>,
    extensions: bool,
    owner: [String; 3],
    now_ms: i64,
    rows: Vec<Row>,
}

#[derive(Serialize)]
struct Statement {
    sql: String,
    values: Value,
}

struct RecordingRead<'a> {
    rows: Vec<Row>,
    statement: &'a mut Option<Statement>,
}

impl DurableJobReadConnection for RecordingRead<'_> {
    type Row = Row;
    type Error = ();

    fn select_jobs(
        &mut self,
        sql: &str,
        bindings: DurableJobReadBindings<'_>,
    ) -> impl Future<Output = Result<Vec<Row>, ()>> {
        let result = match bindings {
            DurableJobReadBindings::JobId(job_id) if self.statement.is_none() => {
                *self.statement = Some(Statement {
                    sql: sql.to_owned(),
                    values: json!([job_id]),
                });
                Ok(std::mem::take(&mut self.rows))
            }
            DurableJobReadBindings::Scoped {
                job_kinds,
                scope,
                limit,
            } if self.statement.is_none() => {
                *self.statement = Some(Statement {
                    sql: sql.to_owned(),
                    values: json!([
                        job_kinds,
                        scope.tenant_id,
                        scope.for_account_id,
                        scope.performed_by_user_id,
                        limit
                    ]),
                });
                Ok(std::mem::take(&mut self.rows))
            }
            _ => Err(()),
        };
        ready(result)
    }
}

async fn read(case: Case) -> Option<Value> {
    let [tenant, account, actor] = case.owner;
    let scope = JobScope::from_admitted_context(tenant, account, actor);
    let selected = IntegrationJobReads::from_installed_extensions(case.extensions);
    let mut statement = None;
    let db = RecordingRead {
        rows: case.rows,
        statement: &mut statement,
    };
    let now = || i128::from(case.now_ms);
    let public = |jobs: Vec<StoredJob>| -> Vec<Box<RawValue>> {
        jobs.into_iter().map(|stored| stored.job).collect()
    };
    let body = if let Some(job_id) = case.job_id {
        let detail = selected.detail(db, &job_id, &scope, now).await.ok()?;
        json!(detail)
    } else if case.active {
        let snapshot = selected.active(db, &scope, now).await.ok()?;
        json!({"completeness": snapshot.completeness, "items": public(snapshot.jobs)})
    } else {
        json!(public(selected.recent(db, &scope, now).await.ok()?))
    };
    Some(json!({"statement": statement?, "body": body}))
}

fn project_fixture() -> Option<Vec<Value>> {
    const MAX_BYTES: u64 = 256 * 1024;
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut input)
        .ok()?;
    if input.len() as u64 > MAX_BYTES {
        return None;
    }
    let cases: Vec<Case> = serde_json::from_slice(&input).ok()?;
    cases
        .into_iter()
        .map(
            |case| match pin!(read(case)).poll(&mut Context::from_waker(Waker::noop())) {
                Poll::Ready(response) => response,
                Poll::Pending => None,
            },
        )
        .collect::<Option<Vec<_>>>()
}

fn main() -> Result<(), &'static str> {
    let output = project_fixture().ok_or("Catalog overview job-read fixture refused")?;
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &output)
        .ok()
        .and_then(|()| stdout.write_all(b"\n").ok())
        .ok_or("Catalog overview job-read frame was not written")
}
