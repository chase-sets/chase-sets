use crate::budget::{self, EBAY, Policy};
use crate::claim::{Batch, Candidate, Rate, Reads, Refusal, claim};
use serde_json::json;
use std::collections::{HashMap, HashSet};

/// A store that answers from fixed facts and records each call.
#[derive(Default)]
struct Store {
    held: HashSet<String>,
    rate: HashMap<String, Rate>,
    active: HashMap<String, i64>,
    moved: HashSet<String>,
    log: Vec<String>,
}

impl Reads for Store {
    type Error = Refusal;
    async fn held(&mut self, connection: &str, provider: &str) -> Result<bool, Refusal> {
        self.log.push(format!("held {connection} {provider}"));
        Ok(self.held.contains(connection))
    }
    async fn rate(
        &mut self,
        provider: &str,
        environment: &str,
        window_ms: i64,
    ) -> Result<Rate, Refusal> {
        self.log
            .push(format!("rate {provider}:{environment} {window_ms}"));
        Ok(self.rate.get(provider).copied().unwrap_or(Rate {
            request_count: 0,
            adaptive_divisor: 1,
            throttled_until: None,
            revision: 1,
        }))
    }
    async fn active(&mut self, connection: &str) -> Result<i64, Refusal> {
        self.log.push(format!("active {connection}"));
        Ok(self.active.get(connection).copied().unwrap_or(0))
    }
    async fn block(&mut self, candidate: &Candidate, reason: &'static str) -> Result<(), Refusal> {
        self.log
            .push(format!("block {} {reason}", candidate.operation));
        Ok(())
    }
    async fn claim(
        &mut self,
        candidate: &Candidate,
        budget: &budget::Budget,
    ) -> Result<(), Refusal> {
        self.log.push(format!(
            "claim {} {}",
            candidate.operation, budget.max_backoff_ms
        ));
        if self.moved.contains(&candidate.operation) {
            return Err(Refusal::Store);
        }
        Ok(())
    }
    async fn spend(
        &mut self,
        provider: &str,
        environment: &str,
        revision: i64,
        requests: i64,
    ) -> Result<(), Refusal> {
        self.log.push(format!(
            "spend {provider}:{environment} r{revision} +{requests}"
        ));
        Ok(())
    }
}

fn candidate(operation: &str, connection: &str, provider: &str, attempts: i64) -> Candidate {
    Candidate {
        operation: operation.into(),
        connection: connection.into(),
        provider: provider.into(),
        environment: "production".into(),
        revision: 1,
        attempts,
    }
}

fn run(store: &mut Store, candidates: &[Candidate], policy: &Policy) -> Result<Batch, Refusal> {
    let future = claim(store, candidates, policy, Some("production"), 1_000_000);
    tokio_free(future)
}

/// Runs a future that never waits on anything but this store.
fn tokio_free<T>(future: impl std::future::Future<Output = T>) -> T {
    use std::task::{Context, Poll, Waker};
    let mut future = std::pin::pin!(future);
    match future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("the fake store never waits"),
    }
}

#[test]
fn each_candidate_meets_the_incumbent_checks_in_order() {
    let mut store = Store::default();
    store.held.insert("held".into());
    store
        .active
        .insert("busy".into(), EBAY.max_in_flight_per_connection);
    let policy = budget::decode(&json!({"incidentMultiplier": 1, "providers": {}})).unwrap();
    let candidates = [
        candidate("o1", "c1", "etsy", 0),
        candidate("o2", "c1", "tcgplayer", 0),
        candidate("o3", "held", "ebay", 0),
        candidate("o4", "busy", "ebay", 0),
        candidate("o5", "c2", "ebay", EBAY.max_attempts),
        candidate("o6", "c2", "ebay", 3),
        candidate("o7", "c2", "ebay", 0),
    ];
    let batch = run(&mut store, &candidates, &policy).unwrap();
    assert_eq!(batch.blocked, 2);
    let claimed: Vec<_> = batch.claimed.iter().map(|c| c.operation.as_str()).collect();
    assert_eq!(claimed, ["o6", "o7"]);
    assert_eq!(
        store.log,
        [
            "block o1 provider-descriptor-unregistered",
            "held held ebay",
            "held busy ebay",
            "rate ebay:production 60000",
            "active busy",
            "held c2 ebay",
            "active c2",
            "block o5 attempts-exhausted",
            "held c2 ebay",
            "claim o6 600000",
            "held c2 ebay",
            "claim o7 600000",
            "spend ebay:production r1 +2",
        ]
    );
}

#[test]
fn a_provider_held_back_reads_nothing_more() {
    let mut store = Store::default();
    let disabled = budget::decode(
        &json!({"incidentMultiplier": 1, "providers": {"ebay:production": {"disabled": true}}}),
    )
    .unwrap();
    let batch = run(&mut store, &[candidate("o1", "c1", "ebay", 0)], &disabled).unwrap();
    assert_eq!(batch, Batch::default());
    assert_eq!(store.log, ["held c1 ebay"]);

    let mut store = Store::default();
    store.rate.insert(
        "ebay".into(),
        Rate {
            request_count: 0,
            adaptive_divisor: 1,
            throttled_until: Some(1_000_001),
            revision: 4,
        },
    );
    let batch = run(
        &mut store,
        &[candidate("o1", "c1", "ebay", 0)],
        &Policy::default(),
    )
    .unwrap();
    assert!(batch.claimed.is_empty());
    assert_eq!(store.log, ["held c1 ebay", "rate ebay:production 60000"]);

    // A throttle that has run out no longer holds.
    let mut store = Store::default();
    store.rate.insert(
        "ebay".into(),
        Rate {
            request_count: 0,
            adaptive_divisor: 1,
            throttled_until: Some(1_000_000),
            revision: 4,
        },
    );
    let batch = run(
        &mut store,
        &[candidate("o1", "c1", "ebay", 0)],
        &Policy::default(),
    )
    .unwrap();
    assert_eq!(batch.claimed.len(), 1);
    assert_eq!(store.log.last().unwrap(), "spend ebay:production r4 +1");
}

#[test]
fn the_window_and_the_connection_bound_one_claim() {
    // 600 a window, halved six times: 9 requests, of which 7 are spent.
    let mut store = Store::default();
    store.rate.insert(
        "ebay".into(),
        Rate {
            request_count: 7,
            adaptive_divisor: 64,
            throttled_until: None,
            revision: 2,
        },
    );
    let candidates: Vec<_> = (0..5)
        .map(|n| candidate(&format!("o{n}"), &format!("c{n}"), "ebay", 0))
        .collect();
    let batch = run(&mut store, &candidates, &Policy::default()).unwrap();
    assert_eq!(batch.claimed.len(), 2);
    assert_eq!(store.log.last().unwrap(), "spend ebay:production r2 +2");

    // Eight in flight on one connection at most, counting those this claim takes.
    let mut store = Store::default();
    store.active.insert("c1".into(), 6);
    let candidates: Vec<_> = (0..5)
        .map(|n| candidate(&format!("o{n}"), "c1", "ebay", 0))
        .collect();
    let batch = run(&mut store, &candidates, &Policy::default()).unwrap();
    assert_eq!(batch.claimed.len(), 2);
    assert_eq!(
        store
            .log
            .iter()
            .filter(|line| line.starts_with("active"))
            .count(),
        1
    );
}

#[test]
fn one_claim_takes_sixty_four_at_most_blocks_included() {
    let mut store = Store::default();
    let mut candidates: Vec<_> = (0..10)
        .map(|n| candidate(&format!("b{n}"), "c0", "etsy", 0))
        .collect();
    candidates.extend((0..100).map(|n| candidate(&format!("o{n}"), &format!("c{n}"), "ebay", 0)));
    let batch = run(&mut store, &candidates, &Policy::default()).unwrap();
    assert_eq!(batch.blocked, 10);
    assert_eq!(batch.claimed.len(), 54);
}

#[test]
fn a_refusal_ends_the_claim() {
    let mut store = Store::default();
    let invalid = candidate("o1", "c1", "Ebay", 0);
    assert_eq!(
        run(&mut store, &[invalid], &Policy::default()),
        Err(Refusal::Identity)
    );
    let mut store = Store::default();
    store.moved.insert("o2".into());
    let candidates = [
        candidate("o1", "c1", "ebay", 0),
        candidate("o2", "c2", "ebay", 0),
    ];
    assert_eq!(
        run(&mut store, &candidates, &Policy::default()),
        Err(Refusal::Store)
    );
    // Nothing is spent: the incumbent's transaction rolls back.
    assert!(!store.log.iter().any(|line| line.starts_with("spend")));
}
