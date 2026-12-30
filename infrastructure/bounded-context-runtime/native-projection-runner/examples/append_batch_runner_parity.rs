//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
//! A job that makes the appends its input names, each batch in a transaction of its own.
use chase_sets_projection_runner::postgres::{
    Audit, Endpoint, Error, Handler,
    append::{Append, Context, Decided, Named, commit_wakes},
    job::{Job, JobPass, Schedule, run_job_fenced},
};
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    num::NonZeroU32,
    time::Duration,
};
use url::Url;

const DB: &str = "append_batch_runner_parity";
const TARGET: &str = "fixture";

struct Batches(Vec<Value>);

impl Job for Batches {
    const SCHEDULE: Schedule = Schedule {
        name: "fixture.append-batches",
        target: TARGET,
        statement_seconds: NonZeroU32::new(30).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(30).unwrap(),
        pass_timeout: Duration::from_secs(120),
    };
    type Item = Value;

    async fn due(&self, _: &mut Handler<'_>) -> Result<Vec<Value>, Error> {
        Ok(self.0.clone())
    }

    async fn run(&self, handler: &mut Handler<'_>, batch: &Value) -> Result<bool, Error> {
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let context = Context {
            audit: Audit {
                performed_by_user_id: "usr_fixture".into(),
                for_account_id: "acc_fixture".into(),
                tenant_id: "tnt_fixture".into(),
            },
            trace_id: text(&batch["trace"]["traceId"]),
            span_id: text(&batch["trace"]["spanId"]),
            parent_span_id: None,
            trace_state: None,
        };
        let given = batch["appends"].as_array().ok_or(Error::State)?;
        let events = given.iter().map(|append| decided(&append["events"]));
        let events: Vec<_> = events.collect::<Option<_>>().ok_or(Error::State)?;
        let ids: Vec<Vec<String>> = given
            .iter()
            .map(|append| append["ids"].as_array().into_iter().flatten())
            .map(|ids| ids.filter_map(text).collect())
            .collect();
        let mut appends = Vec::with_capacity(given.len());
        for ((append, events), ids) in given.iter().zip(&events).zip(&ids) {
            let write = Append {
                stream: append["stream"].as_str().ok_or(Error::State)?,
                loaded: append["loaded"].as_i64().ok_or(Error::State)?,
                events,
            };
            let named = Named {
                ids,
                occurred: append["occurred"].as_str(),
            };
            appends.push((write, (!ids.is_empty()).then_some(named)));
        }
        if let Some(metadata) = batch.get("metadata") {
            let writes = appends.iter().map(|(write, _)| (*write, metadata));
            let writes: Vec<_> = writes.collect();
            handler.append_all_with(&context, &writes).await?;
        } else {
            handler.append_named(&context, &appends).await?;
        }
        Ok(true)
    }
}

fn decided(events: &Value) -> Option<Vec<Decided>> {
    let event = |event: &Value| {
        Some(Decided {
            kind: event["kind"].as_str()?.to_owned().leak(),
            payload: event["payload"].clone(),
        })
    };
    events.as_array()?.iter().map(event).collect()
}

fn endpoint<'a>(
    v: &'a Value,
    key: &str,
    schema: &'a str,
    role: &'a str,
    comment: &'a str,
) -> Option<Endpoint<'a>> {
    let login = v.get(key)?.as_str()?;
    let parsed = Url::parse(login).ok()?;
    if parsed.host_str() != Some("localhost")
        || !matches!(parsed.port(), Some(p) if p > 0 && p != 5432)
        || parsed.path() != "/append_batch_runner_parity"
        || parsed.username() != role
    {
        return None;
    }
    Some(Endpoint {
        url: login,
        database: DB,
        role,
        schema,
        database_comment: Some(comment),
    })
}

/// How each batch ended. One that failed ends its own pass only.
async fn probe(data: Value) -> Option<Vec<String>> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    commit_wakes(vec![TARGET.into()]);
    let comment = format!("append-batch-runner-parity:{marker}");
    let at = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let target = at("target", "batch_native", "batch_target_writer")?;
    let control = at("control", "batch_control", "batch_lease_writer")?;
    let mut ended = Vec::new();
    for batch in data.get("batches")?.as_array()? {
        let job = Batches(vec![batch.clone()]);
        // Due again a millisecond after the last pass began.
        tokio::time::sleep(Duration::from_millis(5)).await;
        let pass = run_job_fenced(&job, 1, target, control, "append-batch-native").await;
        ended.push(match pass {
            Ok(JobPass::Ran { acted: 1, .. }) => "appended".into(),
            other => format!("{other:?}").to_lowercase(),
        });
    }
    Some(ended)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    const MOST: u64 = 16 * 1024 * 1024;
    let mut input = Vec::new();
    io::stdin().take(MOST).read_to_end(&mut input)?;
    let ended = match serde_json::from_slice(&input) {
        Ok(data) => probe(data).await,
        Err(_) => None,
    };
    serde_json::to_writer(io::stdout().lock(), &ended)?;
    io::stdout().lock().write_all(b"\n")
}
