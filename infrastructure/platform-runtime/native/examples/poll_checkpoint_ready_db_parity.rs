use std::io::{self, BufRead, Read, Write};
use std::pin::pin;
use std::process::ExitCode;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::{
    CheckpointReadyBinding, CheckpointReadyError, CheckpointReadyErrorCause, CheckpointReadyRow,
    CheckpointReadyTransaction, PollCheckpoint, record_poll_checkpoint_ready,
};
use serde_json::{Value, json};

const CHECKPOINT: PollCheckpoint<'static> = PollCheckpoint {
    key: "identity-founders-cohort-projection:identity:v1",
    source: "identity",
    target: "identity",
    projection: "identity-founders-cohort-projection",
    position: 9_007_199_254_740_993,
};
const NOW_MS: i64 = 1_796_119_200_123;
const MAX_REPLY_BYTES: u64 = 8 * 1024;

#[derive(Debug)]
enum FixtureError {
    Protocol,
    CommitRefused,
}

fn send(message: Value) -> Result<(), FixtureError> {
    let mut out = io::stdout().lock();
    writeln!(out, "{message}")
        .and_then(|()| out.flush())
        .map_err(|_| FixtureError::Protocol)
}

fn reply() -> Result<(Value, usize), FixtureError> {
    let mut frame = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_REPLY_BYTES + 1)
        .read_until(b'\n', &mut frame)
        .map_err(|_| FixtureError::Protocol)?;
    if frame.len() as u64 > MAX_REPLY_BYTES || frame.last() != Some(&b'\n') {
        return Err(FixtureError::Protocol);
    }
    let value = serde_json::from_slice(&frame).map_err(|_| FixtureError::Protocol)?;

    // Count members on the wire: Value alone would silently collapse duplicate keys.
    let (mut quoted, mut escaped, mut members) = (false, false, 0);
    for byte in frame {
        match byte {
            _ if escaped => escaped = false,
            b'\\' if quoted => escaped = true,
            b'"' => quoted = !quoted,
            b':' if !quoted => members += 1,
            _ => {}
        }
    }
    Ok((value, members))
}

fn expect_ok(message: Value) -> Result<(), FixtureError> {
    send(message)?;
    let (value, members) = reply()?;
    if members == 1 && value == json!({ "kind": "ok" }) {
        Ok(())
    } else {
        Err(FixtureError::Protocol)
    }
}

fn operation(kind: &str, statement: &str, bindings: &[CheckpointReadyBinding<'_>]) -> Value {
    use CheckpointReadyBinding::*;
    let params: Vec<_> = bindings
        .iter()
        .map(|binding| match binding {
            Text(text) | Json(text) => json!(text),
            NullText => Value::Null,
            Position(position) => json!(position.to_string()),
            Version(version) => json!(version),
            Timestamp(time) => json!(time.unix_timestamp_nanos() / 1_000_000),
        })
        .collect();
    json!({ "kind": kind, "statement": statement, "params": params })
}

fn row(value: Value, members: usize) -> Option<CheckpointReadyRow> {
    if members != 9 || value.as_object()?.len() != 2 || value["kind"] != "row" {
        return None;
    }
    let row = value.get("value")?.as_object()?;
    if row.len() != 7 {
        return None;
    }
    let text = |key| Some(row.get(key)?.as_str()?.to_owned());
    let nullable_text = |key| match row.get(key)? {
        Value::Null => Some(None),
        Value::String(text) => Some(Some(text.clone())),
        _ => None,
    };
    let decimal = row.get("position")?.as_str()?;
    let position: i64 = decimal.parse().ok()?;
    if position.to_string() != decimal {
        return None;
    }
    Some(CheckpointReadyRow {
        key: text("key")?,
        source: text("source")?,
        target: text("target")?,
        projection: text("projection")?,
        position,
        cursor: nullable_text("cursor")?,
        correlation_id: nullable_text("correlationId")?,
    })
}

// The test host owns the disposable session; stdin supplies only operation receipts.
struct Fixture {
    drained: bool,
}

impl CheckpointReadyTransaction for Fixture {
    type Error = FixtureError;

    fn checkpoint_ready_drained(&self) -> bool {
        self.drained
    }

    async fn begin(&mut self) -> Result<(), Self::Error> {
        self.drained = false;
        expect_ok(json!({ "kind": "begin" }))
    }

    async fn upsert(
        &mut self,
        statement: &'static str,
        bindings: [CheckpointReadyBinding<'_>; 12],
    ) -> Result<Vec<CheckpointReadyRow>, Self::Error> {
        send(operation("upsert", statement, &bindings))?;
        let (value, members) = reply()?;
        Ok(vec![row(value, members).ok_or(FixtureError::Protocol)?])
    }

    async fn execute(
        &mut self,
        statement: &'static str,
        bindings: &[CheckpointReadyBinding<'_>],
    ) -> Result<(), Self::Error> {
        use CheckpointReadyBinding::{Position, Text};
        let kind = match bindings {
            [Text(_), Text(_), Position(_)] => "satisfy",
            [Text(_), Text(_)] => "notify",
            _ => return Err(FixtureError::Protocol),
        };
        expect_ok(operation(kind, statement, bindings))
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        send(json!({ "kind": "commit" }))?;
        let (value, members) = reply()?;
        if members != 1 {
            return Err(FixtureError::Protocol);
        }
        if value == json!({ "kind": "ok" }) {
            self.drained = true;
            Ok(())
        } else if value == json!({ "kind": "commit-refused" }) {
            Err(FixtureError::CommitRefused)
        } else {
            Err(FixtureError::Protocol)
        }
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        expect_ok(json!({ "kind": "rollback" }))?;
        self.drained = true;
        Ok(())
    }
}

fn run() -> Result<(), FixtureError> {
    let mut fixture = Fixture { drained: true };
    let future = record_poll_checkpoint_ready(&mut fixture, CHECKPOINT, || NOW_MS, || true);
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Ok(row)) => send(json!({
            "kind": "result", "outcome": "committed", "position": row.position.to_string()
        })),
        Poll::Ready(Err(CheckpointReadyError {
            cause: CheckpointReadyErrorCause::CommitUnconfirmed(FixtureError::CommitRefused),
            rollback_failure: None,
        })) => send(json!({ "kind": "result", "outcome": "commit-refused" })),
        _ => Err(FixtureError::Protocol),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => {
            eprintln!("checkpoint readiness parity fixture failed");
            ExitCode::FAILURE
        }
    }
}
