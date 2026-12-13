use chase_sets_native_fresh_policy_window::{ActivePolicyRow, WindowError};
use chase_sets_settlement_payout_policy_windows::{
    DecodeError, PayoutPolicyRead, Policy, SettlementPayoutDocuments, read,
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
    reads: Mutex<VecDeque<Value>>,
}

impl SettlementPayoutDocuments for Owner<'_> {
    type Error = ();

    async fn select(&self, read: PayoutPolicyRead) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
        assert_eq!(read.policy_key(), self.key);
        assert!(
            read.statement()
                .split_whitespace()
                .eq(self.statement.split_whitespace())
        );
        let rows = self
            .reads
            .lock()
            .unwrap()
            .pop_front()
            .expect("unexpected extra read");
        if rows.is_null() {
            return Err(());
        }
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
        serde_json::from_reader(stdin().lock()).expect("Settlement payout-policy oracle");
    let at = fixture["at"].as_str().unwrap();
    let policies = fixture["policies"].as_array().unwrap();
    assert_eq!(policies.len(), 2);
    let mut outcomes = (0, 0);
    let mut windows = 0;
    for (policy, source) in [Policy::Bounds, Policy::Fee].into_iter().zip(policies) {
        let key = policy.key();
        assert_eq!(source["key"], key);
        assert_eq!(policy.launch(), source["defaultValue"], "{key}");
        for case in source["checks"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let result = policy.decode(case["raw"].clone());
            if let Some(error_class) = case["error"]["name"].as_str() {
                let error = result.expect_err(name);
                assert_eq!(
                    error_class == "TypeError",
                    error == DecodeError::Coercion,
                    "{name}"
                );
                assert_eq!(
                    error.to_string(),
                    case["error"]["message"].as_str().unwrap(),
                    "{name}"
                );
                outcomes.1 += 1;
            } else {
                assert_eq!(result.unwrap(), case["value"], "{name}");
                outcomes.0 += 1;
            }
        }
        for case in source["windows"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let owner = Owner {
                statement: fixture["statement"].as_str().unwrap(),
                key,
                reads: Mutex::new(case["reads"].as_array().unwrap().clone().into()),
            };
            let mut task = pin!(read(&owner, policy, at));
            let Poll::Ready(result) = task.as_mut().poll(&mut Context::from_waker(Waker::noop()))
            else {
                panic!("{key}: {name}: in-memory owner must return immediately");
            };
            if let Some(phase) = case["phase"].as_str() {
                let expected = match phase {
                    "current-read" => WindowError::CurrentRead(()),
                    "upcoming-read" => WindowError::UpcomingRead(()),
                    "current-decode" => WindowError::CurrentDecode(DecodeError::Object(policy)),
                    "upcoming-decode" => WindowError::UpcomingDecode(DecodeError::Object(policy)),
                    _ => panic!("unknown test phase {phase}"),
                };
                assert_eq!(result.expect_err(name), expected, "{key}: {name}");
            } else {
                let actual = result.unwrap();
                assert_eq!(actual.resolved_at, at, "{key}: {name}");
                assert_eq!(
                    json!({
                        "current":{"value":actual.current.value, "effectiveFrom":actual.current.effective_from},
                        "upcoming":actual.upcoming.iter().map(|row| json!({
                            "value":row.value, "effectiveFrom":row.effective_from, "effectiveUntil":row.effective_until
                        })).collect::<Vec<_>>()
                    }),
                    case["value"],
                    "{key}: {name}"
                );
            }
            assert!(
                owner.reads.lock().unwrap().is_empty(),
                "{key}: {name}: skipped read"
            );
            windows += 1;
        }
    }
    assert_eq!(outcomes, (12, 23));
    assert_eq!(windows, 12);
    println!(
        "Settlement payout policy: 2 defaults, 12 accepted and 23 refused decoder cases, 12 owner-window comparisons match."
    );
}
