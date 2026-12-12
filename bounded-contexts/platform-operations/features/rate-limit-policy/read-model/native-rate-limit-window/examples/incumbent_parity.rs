use chase_sets_native_fresh_policy_window::{ActivePolicyRow, WindowError};
use chase_sets_platform_public_rate_limit_window::{
    DecodeError, RateLimitPolicyDocuments, RateLimitPolicyRead, decode, launch, read,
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

impl RateLimitPolicyDocuments for Owner<'_> {
    type Error = ();

    async fn select(&self, read: RateLimitPolicyRead) -> Result<Vec<ActivePolicyRow<Value>>, ()> {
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
        serde_json::from_reader(stdin().lock()).expect("Platform Operations rate-limit oracle");
    assert_eq!(launch(), fixture["defaultValue"]);
    let mut outcomes = (0, 0);
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let result = decode(case["raw"].clone());
        if let Some(expected_name) = case["error"]["name"].as_str() {
            let error = result.expect_err(name);
            if expected_name == "TypeError" {
                assert_eq!(error, DecodeError::Coercion, "{name}");
            } else {
                assert_eq!(expected_name, "RateLimitPolicyDomainError", "{name}");
                assert_eq!(
                    error.to_string(),
                    case["error"]["message"].as_str().unwrap(),
                    "{name}"
                );
            }
            outcomes.1 += 1;
        } else {
            assert_eq!(result.unwrap(), case["value"], "{name}");
            outcomes.0 += 1;
        }
    }
    assert_eq!(outcomes, (14, 17));

    let at = fixture["at"].as_str().unwrap();
    let mut windows = 0;
    for case in fixture["windows"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let owner = Owner {
            statement: fixture["statement"].as_str().unwrap(),
            key: fixture["key"].as_str().unwrap(),
            reads: Mutex::new(case["reads"].as_array().unwrap().clone().into()),
        };
        let mut task = pin!(read(&owner, at));
        let Poll::Ready(result) = task.as_mut().poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("{name}: fixture capability must resolve synchronously");
        };
        if let Some(failure) = case["failure"].as_str() {
            let expected = match failure {
                "current-read" => WindowError::CurrentRead(()),
                "upcoming-read" => WindowError::UpcomingRead(()),
                "current-decode" => WindowError::CurrentDecode(DecodeError::Multiplier),
                "upcoming-decode" => WindowError::UpcomingDecode(DecodeError::Multiplier),
                _ => panic!("{name}: unknown failure {failure}"),
            };
            assert_eq!(result.expect_err(name), expected, "{name}");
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
            owner.reads.lock().unwrap().is_empty(),
            "{name}: skipped read"
        );
        windows += 1;
    }
    assert_eq!(windows, 6);
    println!(
        "Rate-limit public policy: compiled default, 14 accepted and 17 refused decoder cases, and 6 owner-window comparisons match."
    );
}
