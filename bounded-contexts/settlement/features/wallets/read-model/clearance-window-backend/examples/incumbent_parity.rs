use chase_sets_native_fresh_policy_window::{ActivePolicyRow, WindowError};
use chase_sets_settlement_clearance_window::{
    ClearanceDocumentsRead, ClearancePolicy, SettlementClearanceDocuments, decode,
    read_public_clearance_window,
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    future::Future,
    io::stdin,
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
        rows.as_array().ok_or(()).map(|rows| {
            rows.iter()
                .map(|row| ActivePolicyRow {
                    value: row["value"].clone(),
                    effective_from: row["effective_from"].as_str().unwrap().into(),
                    effective_until: row["effective_until"].as_str().map(str::to_owned),
                })
                .collect()
        })
    }
}

fn main() {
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
                let upcoming = window
                    .upcoming
                    .iter()
                    .map(|entry| {
                        json!({
                            "value": encoded(&entry.value),
                            "effectiveFrom": entry.effective_from,
                            "effectiveUntil": entry.effective_until,
                        })
                    })
                    .collect::<Vec<_>>();
                let encoded = json!({
                    "current": {
                        "value": encoded(&window.current.value),
                        "effectiveFrom": window.current.effective_from,
                    },
                    "upcoming": upcoming,
                });
                assert_eq!(encoded, case["window"], "{name}");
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
