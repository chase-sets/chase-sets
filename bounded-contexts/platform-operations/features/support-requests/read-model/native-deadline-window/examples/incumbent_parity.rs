use chase_sets_native_fresh_policy_window::{ActivePolicyRow, WindowError};
use chase_sets_platform_support_deadline_window::{
    DecodeError, SupportDeadlineDocuments, SupportDeadlineRead, decode, launch, read,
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

struct Owner<'a> {
    statement: &'a str,
    key: &'a str,
    rows: Mutex<VecDeque<Value>>,
}

impl SupportDeadlineDocuments for Owner<'_> {
    type Error = ();

    async fn select(&self, read: SupportDeadlineRead) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        assert_eq!(read.policy_key(), self.key);
        assert!(
            read.statement()
                .split_whitespace()
                .eq(self.statement.split_whitespace())
        );
        let rows = self
            .rows
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected extra read");
        Ok(rows
            .as_array()
            .unwrap()
            .iter()
            .map(|row| ActivePolicyRow {
                value: row["value"].clone(),
                effective_from: row["effective_from"].as_str().unwrap().into(),
                effective_until: row["effective_until"].as_str().map(str::to_owned),
            })
            .collect())
    }
}

fn main() {
    let fixture: Value =
        serde_json::from_reader(stdin().lock()).expect("Platform Operations oracle");
    assert_eq!(Value::Object(launch()), fixture["defaultValue"]);
    assert_eq!(launch().len(), 12);
    let mut outcomes = (0, 0);
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let result = decode(case["raw"].clone());
        if case["refused"] == true {
            assert!(result.is_err(), "{name}");
            outcomes.1 += 1;
        } else {
            assert_eq!(Value::Object(result.unwrap()), case["value"], "{name}");
            outcomes.0 += 1;
        }
    }
    assert_eq!(outcomes, (7, 14));

    let at = fixture["at"].as_str().unwrap();
    let mut windows = 0;
    for case in fixture["windows"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let owner = Owner {
            statement: fixture["statement"].as_str().unwrap(),
            key: fixture["key"].as_str().unwrap(),
            rows: Mutex::new(case["reads"].as_array().unwrap().clone().into()),
        };
        let mut task = pin!(read(&owner, at));
        let Poll::Ready(result) = task.as_mut().poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("{name}: fixture capability must resolve synchronously");
        };
        if case["refused"] == true {
            assert_eq!(
                result,
                Err(WindowError::UpcomingDecode(
                    DecodeError::StructuralSellerNull("refund-status")
                ))
            );
        } else {
            let actual = result.unwrap();
            assert_eq!(actual.resolved_at, at, "{name}");
            assert_eq!(
                json!({
                    "current":{"value":actual.current.value, "effectiveFrom":actual.current.effective_from},
                    "upcoming":actual.upcoming.iter().map(|row| json!({
                        "value":row.value, "effectiveFrom":row.effective_from, "effectiveUntil":row.effective_until
                    })).collect::<Vec<_>>()
                }),
                case["value"],
                "{name}"
            );
        }
        assert!(
            owner.rows.lock().unwrap().is_empty(),
            "{name}: skipped read"
        );
        windows += 1;
    }
    assert_eq!(windows, 3);
    println!(
        "Support-deadline policy: 12 compiled defaults, 7 accepted and 14 refused decoder cases, and 3 owner-window comparisons match."
    );
}
