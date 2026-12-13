use chase_sets_native_fresh_policy_window::{
    ACTIVE_ORDERED_SQL, ActivePolicyRow, OrderedActiveDocuments, WindowError, resolve_fresh_window,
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

struct Source(Mutex<VecDeque<Value>>);

impl OrderedActiveDocuments for Source {
    type Raw = Value;
    type Error = ();

    async fn read_active(&self) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        let rows = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected owner read");
        rows.as_array().ok_or(()).map(|rows| {
            rows.iter()
                .map(|row| ActivePolicyRow {
                    value: row["value"].clone(),
                    effective_from: row["effective_from"].as_str().expect("from").into(),
                    effective_until: row["effective_until"].as_str().map(str::to_owned),
                })
                .collect()
        })
    }
}

fn main() {
    let fixture: Value = serde_json::from_reader(stdin().lock()).expect("incumbent fixture");
    let at = fixture["at"].as_str().expect("fixed server instant");
    let sql = fixture["sql"]
        .as_str()
        .expect("recorded incumbent statement");
    assert!(
        ACTIVE_ORDERED_SQL
            .split_whitespace()
            .eq(sql.split_whitespace())
    );
    let cases = fixture["cases"].as_array().expect("incumbent case list");
    let mut successful = 0;
    let mut refused = 0;
    for case in cases {
        let name = case["name"].as_str().expect("name");
        let source = Source(Mutex::new(
            case["reads"]
                .as_array()
                .expect("read schedule")
                .clone()
                .into(),
        ));
        let mut run = pin!(resolve_fresh_window(
            &source,
            at,
            || json!({"holdDays":2}),
            |raw| {
                raw["holdDays"]
                    .as_i64()
                    .map(|days| json!({"holdDays": days}))
                    .ok_or(())
            }
        ));
        let Poll::Ready(result) = run.as_mut().poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("{name}: synthetic owner must be ready");
        };
        let kind = match result {
            Ok(window) => {
                assert_eq!(window.resolved_at, at, "{name}");
                let upcoming = window
                    .upcoming
                    .iter()
                    .map(|row| {
                        json!({
                            "value": row.value,
                            "effectiveFrom": row.effective_from,
                            "effectiveUntil": row.effective_until,
                        })
                    })
                    .collect::<Vec<_>>();
                assert_eq!(
                    json!({
                        "current": {"value": window.current.value, "effectiveFrom": window.current.effective_from},
                        "upcoming": upcoming,
                    }),
                    case["window"],
                    "{name}"
                );
                successful += 1;
                "ok"
            }
            Err(error) => {
                refused += 1;
                match error {
                    WindowError::CurrentRead(()) => "currentRead",
                    WindowError::CurrentDecode(()) => "currentDecode",
                    WindowError::UpcomingRead(()) => "upcomingRead",
                    WindowError::UpcomingDecode(()) => "upcomingDecode",
                    WindowError::InvalidResolutionInstant => panic!("{name}: invalid fixture time"),
                }
            }
        };
        assert_eq!(kind, case["outcome"].as_str().expect("outcome"), "{name}");
        assert!(source.0.lock().unwrap().is_empty(), "{name}: skipped read");
    }
    assert_eq!((successful, refused), (3, 4), "incomplete owner fixture");
    println!(
        "Exact active-policy statement; {successful} incumbent windows and {refused} refusal stages match."
    );
}
