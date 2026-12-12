//! Disposable fixture worker. It emits one fixed read and has no database authority.

#[path = "support/fixture_transport.rs"]
mod fixture_transport;

use std::{
    cell::RefCell,
    io::{self, BufRead, Write},
    process::ExitCode,
};

use chase_sets_discovery_google_shopping_feed_rows::diagnostics_snapshot::{
    DiagnosticsProjection, DiagnosticsReader, read_diagnostics_snapshot,
};
use fixture_transport::{MAX_REQUEST_BYTES, MAX_ROWS_BYTES, Transport, finish};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    limit: Option<f64>,
    now_ms: i64,
}

struct Reader<'a, R, W>(&'a RefCell<Transport<R, W>>);

impl<R: BufRead, W: Write> DiagnosticsReader for Reader<'_, R, W> {
    type Error = io::Error;

    async fn snapshot(
        &self,
        sql: &'static str,
        args: [u16; 1],
    ) -> io::Result<Vec<DiagnosticsProjection>> {
        let mut transport = self.0.borrow_mut();
        transport.send(json!({
            "kind": "query",
            "statement": "diagnostics",
            "sql": sql,
            "params": args,
        }))?;
        transport.receive(MAX_ROWS_BYTES)
    }
}

fn run<R: BufRead, W: Write>(input: R, output: W) -> io::Result<()> {
    let mut transport = Transport { input, output };
    let request: Request = transport.receive(MAX_REQUEST_BYTES)?;
    let transport = RefCell::new(transport);
    let body = finish(read_diagnostics_snapshot(
        &Reader(&transport),
        request.limit,
        request.now_ms,
    ))?;
    transport.borrow_mut().confirm(body)
}

fn main() -> ExitCode {
    if run(io::stdin().lock(), io::stdout().lock()).is_ok() {
        ExitCode::SUCCESS
    } else {
        eprintln!("diagnostics snapshot parity fixture refused");
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn fixture() -> Value {
        serde_json::from_str(include_str!(
            "../../../api/diagnostics-snapshot-fixture.json"
        ))
        .unwrap()
    }

    fn exchange(request: Value, rows: Value, expected: Value) -> (io::Result<()>, Vec<Value>) {
        let input = format!("{request}\n{rows}\n{expected}\n");
        let mut stdout = Vec::new();
        let result = run(input.as_bytes(), &mut stdout);
        let frames = stdout
            .as_slice()
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        (result, frames)
    }

    #[test]
    fn emits_one_read_then_only_a_match_receipt() {
        let fixture = fixture();
        let (result, frames) = exchange(
            json!({"limit": 50.9, "nowMs": 1780488000000_i64}),
            fixture["rows"].clone(),
            fixture["expected"].clone(),
        );
        result.unwrap();
        assert_eq!(
            frames,
            [
                json!({"kind": "query", "statement": "diagnostics", "sql": include_str!("../src/diagnostics_snapshot.sql"), "params": [50]}),
                json!({"kind": "matched"}),
            ]
        );
    }

    #[test]
    fn refuses_a_different_expected_body_without_emitting_it() {
        let (result, frames) = exchange(
            serde_json::json!({"nowMs": 1780488000000_i64}),
            fixture()["rows"].clone(),
            Value::Null,
        );
        assert!(result.is_err());
        assert_eq!(frames.len(), 1);
    }

    #[test]
    fn refuses_invalid_input_before_read_or_returns_no_result_for_invalid_rows() {
        let (result, frames) = exchange(
            json!({"limit": 50, "nowMs": 1780488000000_i64, "sql": "unexpected"}),
            json!([]),
            Value::Null,
        );
        assert!(result.is_err());
        assert!(frames.is_empty());

        let (result, frames) = exchange(
            json!({"limit": 1, "nowMs": 1780488000000_i64}),
            fixture()["rows"].clone(),
            Value::Null,
        );
        assert!(result.is_err());
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["statement"], "diagnostics");

        let (result, frames) = exchange(
            json!({"nowMs": 1780488000000_i64}),
            json!([{}]),
            Value::Null,
        );
        assert!(result.is_err());
        assert_eq!(frames.len(), 1);
    }
}
