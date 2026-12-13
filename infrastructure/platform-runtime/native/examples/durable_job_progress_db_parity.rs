use std::io::{self, BufRead, Read, Write};
use std::pin::pin;
use std::process::ExitCode;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::{
    DurableJobClaim, DurableJobClaimStatements, DurableJobClaimStore, DurableJobPostgresFailure,
    DurableJobPostgresStore, DurableJobProgressTransaction, DurableJobPublicFields,
    DurableJobStatus,
};
use serde_json::{Value, json};
use time::OffsetDateTime;

const JOBS: &str = "discovery_google_shopping_sync_jobs";
const EVENTS: &str = "discovery_google_shopping_sync_job_events";
const MAX_FRAME: u64 = 8 * 1024;

#[derive(Debug)]
enum FixtureError {
    Protocol,
    CommitRefused,
}

fn send(frame: Value) -> Result<(), FixtureError> {
    let mut out = io::stdout().lock();
    writeln!(out, "{frame}")
        .and_then(|()| out.flush())
        .map_err(|_| FixtureError::Protocol)
}

fn exchange(frame: Value) -> Result<Value, FixtureError> {
    send(frame)?;
    let mut bytes = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_FRAME + 1)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| FixtureError::Protocol)?;
    if bytes.len() as u64 > MAX_FRAME || bytes.last() != Some(&b'\n') {
        return Err(FixtureError::Protocol);
    }
    serde_json::from_slice(&bytes).map_err(|_| FixtureError::Protocol)
}

fn expect_ok(frame: Value) -> Result<(), FixtureError> {
    if exchange(frame)? == json!({"kind":"ok"}) {
        Ok(())
    } else {
        Err(FixtureError::Protocol)
    }
}

fn public_event(job_id: &str, row: &Value) -> Result<Value, FixtureError> {
    if row.as_object().map(|object| object.len()) != Some(9) || row["status"] != "running" {
        return Err(FixtureError::Protocol);
    }
    let text = |key: &str| {
        row.get(key)
            .and_then(Value::as_str)
            .ok_or(FixtureError::Protocol)
    };
    let nullable = |key: &str| match row.get(key) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        _ => Err(FixtureError::Protocol),
    };
    Ok(DurableJobPublicFields {
        job_id,
        job_kind: text("job_kind")?,
        status: DurableJobStatus::Running,
        progress: row.get("progress").ok_or(FixtureError::Protocol)?,
        result: Some(row.get("result").ok_or(FixtureError::Protocol)?),
        error_message: nullable("error_message")?,
        created_at: text("created_at")?,
        started_at: nullable("started_at")?,
        completed_at: nullable("completed_at")?,
        updated_at: text("updated_at")?,
    }
    .to_json())
}

// Only the test parent knows or can access the disposable database.
struct Fixture {
    drained: bool,
}

impl DurableJobProgressTransaction for Fixture {
    type Row = Value;
    type Error = FixtureError;

    fn drained(&self) -> bool {
        self.drained
    }

    async fn renew_autocommit(
        &mut self,
        _sql: &str,
        _claim: DurableJobClaim<'_>,
    ) -> Result<u64, Self::Error> {
        Err(FixtureError::Protocol)
    }

    async fn begin(&mut self) -> Result<(), Self::Error> {
        self.drained = false;
        expect_ok(json!({"kind":"begin"}))
    }

    async fn update(
        &mut self,
        sql: &str,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        result: Option<&Value>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        let answer = exchange(json!({
            "kind":"update", "statement":sql,
            "params":[claim.job_id,claim.owner_id,progress.to_string(),result.map(Value::to_string),claim.ttl_ms.to_string()],
        }))?;
        if answer == json!({"kind":"no-row"}) {
            return Ok(None);
        }
        let object = answer.as_object().ok_or(FixtureError::Protocol)?;
        let id = answer["jobId"].as_str().ok_or(FixtureError::Protocol)?;
        if object.len() != 3 || answer["kind"] != "row" {
            return Err(FixtureError::Protocol);
        }
        let event = public_event(id, &answer["value"])?;
        Ok(Some((id.to_owned(), event)))
    }

    async fn append_status(
        &mut self,
        sql: &str,
        job_id: &str,
        snapshot: &Value,
    ) -> Result<Option<i32>, Self::Error> {
        let answer = exchange(json!({
            "kind":"append", "statement":sql,
            "params":[job_id,snapshot.to_string()],
        }))?;
        let sequence = answer["sequence"]
            .as_i64()
            .and_then(|value| i32::try_from(value).ok())
            .filter(|&value| value > 0)
            .ok_or(FixtureError::Protocol)?;
        if answer != json!({"kind":"sequence", "sequence":sequence}) {
            return Err(FixtureError::Protocol);
        }
        Ok(Some(sequence))
    }

    async fn notify_status(
        &mut self,
        sql: &'static str,
        channel: &str,
        payload: &str,
    ) -> Result<(), Self::Error> {
        expect_ok(json!({"kind":"notify", "statement":sql, "params":[channel,payload]}))
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        let answer = exchange(json!({"kind":"commit"}))?;
        if answer == json!({"kind":"ok"}) {
            self.drained = true;
            Ok(())
        } else if answer == json!({"kind":"commit-refused"}) {
            Err(FixtureError::CommitRefused)
        } else {
            Err(FixtureError::Protocol)
        }
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        expect_ok(json!({"kind":"rollback"}))?;
        self.drained = true;
        Ok(())
    }
}

fn ready<T>(operation: impl Future<Output = T>) -> Result<T, FixtureError> {
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => Ok(result),
        Poll::Pending => Err(FixtureError::Protocol),
    }
}

fn run() -> Result<(), FixtureError> {
    let mut mode = std::env::args().skip(1);
    let mode_name = mode.next().ok_or(FixtureError::Protocol)?;
    if mode.next().is_some() {
        return Err(FixtureError::Protocol);
    }
    let result = match mode_name.as_str() {
        "omit" => None,
        "clear" => Some(None),
        _ => return Err(FixtureError::Protocol),
    };
    let statements =
        DurableJobClaimStatements::new(JOBS, EVENTS, EVENTS).map_err(|_| FixtureError::Protocol)?;
    let mut store = DurableJobPostgresStore::new(
        Fixture { drained: true },
        statements,
        |snapshot: &Value| snapshot.clone(),
        || OffsetDateTime::UNIX_EPOCH,
    );
    let claim = DurableJobClaim {
        job_id: "parity-job",
        owner_id: "parity-owner",
        ttl_ms: 60_000,
    };
    let outcome = match ready(store.update_progress(claim, &json!({"completed":7}), result))? {
        Ok(true) => "committed",
        Ok(false) => "claim-refused",
        Err(error)
            if matches!(
                error.cause,
                DurableJobPostgresFailure::CommitUnconfirmed(FixtureError::CommitRefused)
            ) && error.rollback_failure.is_none() =>
        {
            "commit-refused"
        }
        Err(_) => return Err(FixtureError::Protocol),
    };
    send(json!({"kind":"result","outcome":outcome}))
}

fn main() -> ExitCode {
    if run().is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}
