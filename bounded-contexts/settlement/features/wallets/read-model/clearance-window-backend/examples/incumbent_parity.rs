use chase_sets_native_fresh_policy_window::{ActivePolicyRow, WindowError};
use chase_sets_settlement_clearance_window::{
    ClearanceDocumentsRead, ClearancePolicy, SettlementClearanceDocuments, decode,
    read_public_clearance_window,
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    future::Future,
    io::{BufRead, BufReader, Stdin, Write, stdin, stdout},
    pin::pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

fn encoded(policy: &ClearancePolicy) -> Value {
    json!({
        "baseClearanceDays": policy.base_clearance_days,
        "extendedClearanceDays": policy.extended_clearance_days,
        "highValueThresholdAmount": policy.high_value_threshold_amount,
    })
}

fn window_json(
    window: &chase_sets_native_fresh_policy_window::FreshWindow<ClearancePolicy>,
) -> Value {
    json!({
        "current": {
            "value": encoded(&window.current.value),
            "effectiveFrom": window.current.effective_from,
        },
        "upcoming": window.upcoming.iter().map(|entry| json!({
            "value": encoded(&entry.value),
            "effectiveFrom": entry.effective_from,
            "effectiveUntil": entry.effective_until,
        })).collect::<Vec<_>>(),
    })
}

fn decode_rows(rows: &Value) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
    rows.as_array()
        .ok_or(())?
        .iter()
        .map(|row| {
            let effective_until = match row.get("effective_until").ok_or(())? {
                Value::Null => None,
                Value::String(value) => Some(value.clone()),
                _ => return Err(()),
            };
            Ok(ActivePolicyRow {
                value: row.get("value").ok_or(())?.clone(),
                effective_from: row["effective_from"].as_str().ok_or(())?.into(),
                effective_until,
            })
        })
        .collect()
}

struct Pipe(Mutex<BufReader<Stdin>>);

fn receive(input: &mut impl BufRead) -> Value {
    let mut line = String::new();
    input.read_line(&mut line).expect("fixture pipe read");
    serde_json::from_str(&line).expect("fixture pipe JSON")
}

fn send(value: Value) {
    let mut output = stdout().lock();
    writeln!(output, "{value}").expect("fixture pipe write");
    output.flush().expect("fixture pipe flush");
}

impl SettlementClearanceDocuments for Pipe {
    type Error = ();

    async fn select(
        &self,
        read: ClearanceDocumentsRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        send(json!({"kind": "query", "sql": read.sql(), "params": [read.policy_key()]}));
        let reply = receive(&mut *self.0.lock().unwrap());
        decode_rows(reply.get("rows").ok_or(())?)
    }
}

fn run_pipe() {
    let mut input = BufReader::new(stdin());
    let request = receive(&mut input);
    let at = request["at"].as_str().expect("fixture point in time");
    let owner = Pipe(Mutex::new(input));
    let mut task = pin!(read_public_clearance_window(&owner, at));
    let Poll::Ready(Ok(window)) = task.as_mut().poll(&mut Context::from_waker(Waker::noop()))
    else {
        panic!("fixture policy window unavailable");
    };
    send(json!({"kind": "result", "window": window_json(&window)}));
}

struct Owner<'a> {
    expected_sql: &'a str,
    expected_key: &'a str,
    reads: Mutex<VecDeque<Value>>,
}

impl SettlementClearanceDocuments for Owner<'_> {
    type Error = ();

    async fn select(
        &self,
        read: ClearanceDocumentsRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        assert_eq!(read.policy_key(), self.expected_key);
        assert!(
            read.sql()
                .split_whitespace()
                .eq(self.expected_sql.split_whitespace())
        );
        let rows = self
            .reads
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected read");
        decode_rows(&rows)
    }
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--pipe") {
        return run_pipe();
    }
    let fixture: Value =
        serde_json::from_reader(stdin().lock()).expect("Settlement incumbent fixture");
    assert_eq!(encoded(&ClearancePolicy::launch()), fixture["defaultValue"]);
    let at = fixture["at"].as_str().unwrap();
    let cases = fixture["decodeCases"].as_array().unwrap();
    let windows = fixture["windowCases"].as_array().unwrap();
    let mut accepted = 0;
    for (index, case) in cases.iter().enumerate() {
        let result = decode(case["raw"].clone());
        match result {
            Ok(value) => {
                assert_eq!(encoded(&value), case["decoded"], "decode case {index}");
                accepted += 1;
            }
            Err(error) => assert_eq!(format!("{error:?}"), case["error"], "decode case {index}"),
        }
    }
    assert_eq!(
        (accepted, cases.len()),
        (13, 47),
        "incomplete owner decoder corpus"
    );

    for case in windows {
        let name = case["name"].as_str().unwrap();
        let owner = Owner {
            expected_sql: fixture["sql"].as_str().unwrap(),
            expected_key: fixture["policyKey"].as_str().unwrap(),
            reads: Mutex::new(case["reads"].as_array().unwrap().clone().into()),
        };
        let mut run = pin!(read_public_clearance_window(&owner, at));
        let Poll::Ready(result) = run.as_mut().poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("{name}: synthetic owner must be ready");
        };
        let outcome = match result {
            Ok(window) => {
                assert_eq!(window.resolved_at, at, "{name}");
                assert_eq!(window_json(&window), case["window"], "{name}");
                "ok".to_owned()
            }
            Err(WindowError::CurrentRead(())) => "currentRead".to_owned(),
            Err(WindowError::UpcomingRead(())) => "upcomingRead".to_owned(),
            Err(WindowError::CurrentDecode(error)) => format!("currentDecode:{error:?}"),
            Err(WindowError::UpcomingDecode(error)) => format!("upcomingDecode:{error:?}"),
            Err(WindowError::InvalidResolutionInstant) => panic!("{name}: invalid fixture instant"),
        };
        assert_eq!(outcome, case["outcome"], "{name}");
        assert!(
            owner.reads.lock().unwrap().is_empty(),
            "{name}: skipped read"
        );
    }
    assert_eq!(windows.len(), 6, "incomplete owner window corpus");
    println!(
        "Settlement fixed SQL/key, launch default, {accepted} accepted and {} refused decoder cases, and {} owner-window cases match.",
        cases.len() - accepted,
        windows.len()
    );
}
