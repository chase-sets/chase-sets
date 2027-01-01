use super::*;
use crate::Cause;
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::future::pending;

const LIMITS: Limits = Limits {
    claim: Duration::from_secs(120),
    renew: Duration::from_secs(30),
    retry: Duration::from_secs(600),
    rebuild: Duration::from_secs(7_200),
    attempts: 5,
    first_wait: Duration::from_secs(30),
    longest_wait: Duration::from_secs(600),
    patience: Duration::from_secs(15),
};

fn operation(kind: &str) -> Operation {
    Operation {
        id: "op".into(),
        kind: kind.into(),
        context: "catalog".into(),
        projection: Some("items".into()),
        key: Some("items:catalog:v1".into()),
        stream: Some("catalog.item-1".into()),
        token: 3,
        attempt: 1,
        progress: json!({ "asked": true }),
    }
}

struct Fake {
    due: RefCell<Option<Operation>>,
    /// What each call to the host comes to, and how long it takes. The last one goes on.
    calls: RefCell<VecDeque<(Called, u64)>>,
    log: RefCell<Vec<String>>,
    state: RefCell<&'static str>,
    /// When the operator cancels it.
    cancelled: Option<Duration>,
    /// What a renewal of the claim comes to from this one on.
    renewals: Cell<(usize, Result<bool, Cause>)>,
    ends: bool,
    start: Instant,
}

impl Fake {
    fn new(operation: Operation, calls: Vec<(Called, u64)>) -> Self {
        Self {
            due: RefCell::new(Some(operation)),
            calls: RefCell::new(calls.into()),
            log: RefCell::default(),
            state: RefCell::new("running"),
            cancelled: None,
            renewals: Cell::new((usize::MAX, Ok(false))),
            ends: true,
            start: Instant::now(),
        }
    }

    fn says(&self, words: String) {
        self.log.borrow_mut().push(words);
    }

    async fn called(&self, words: String) -> Called {
        self.says(words);
        let (called, seconds) = {
            let mut calls = self.calls.borrow_mut();
            match calls.len() {
                1 => calls[0].clone(),
                _ => calls.pop_front().expect("another call"),
            }
        };
        sleep(Duration::from_secs(seconds)).await;
        called
    }

    async fn worked(&self) -> Worked {
        work(self, self, &LIMITS, pending()).await.unwrap()
    }

    fn log(&self) -> Vec<String> {
        self.log.take()
    }
}

impl Store for Fake {
    async fn claim(&self) -> Result<Option<Operation>, Failure> {
        Ok(self.due.take())
    }

    async fn keep(&self, _: &Operation, progress: &Value) -> Result<bool, Failure> {
        let (left, then) = self.renewals.get();
        if left == 0 {
            return then.map_err(Failure::from);
        }
        self.renewals.set((left - 1, then));
        self.says(format!("keep {progress}"));
        Ok(true)
    }

    async fn end(&self, _: &Operation, result: &Value) -> Result<bool, Failure> {
        self.says(format!("end {result}"));
        Ok(self.ends)
    }

    async fn fail(&self, _: &Operation, failed: &Failed) -> Result<bool, Failure> {
        let Failed {
            error,
            again,
            refund,
        } = failed;
        self.says(format!("fail {error} again {again} refund {refund}"));
        Ok(self.ends)
    }

    async fn state(&self, _: &str) -> Result<Option<String>, Failure> {
        if self.cancelled.is_some_and(|at| self.start.elapsed() >= at) {
            *self.state.borrow_mut() = "cancel_requested";
        }
        Ok(Some((*self.state.borrow()).into()))
    }
}

impl Groups for Fake {
    fn named(&self, context: &str, projection: &str) -> Option<usize> {
        (context == "catalog" && projection == "items").then_some(0)
    }

    fn of(&self, context: &str) -> Vec<usize> {
        if context == "catalog" {
            vec![0, 1]
        } else {
            vec![]
        }
    }

    fn reading(&self, checkpoint: &str) -> Option<usize> {
        (checkpoint == "items:catalog:v1").then_some(0)
    }

    fn lease(&self, group: usize) -> String {
        format!("projection-group:{group}")
    }

    async fn rebuild(&self, group: usize, begun: bool) -> Called {
        self.called(format!("rebuild {group} begun {begun}")).await
    }

    async fn retry(&self, group: usize, checkpoint: &str, stream: &str) -> Called {
        self.called(format!("retry {group} {checkpoint} {stream}"))
            .await
    }
}

const KEPT: &str = r#"keep {"asked":true,"state":"running"}"#;
const DONE: &str = r#"end {"state":"completed"}"#;

fn failed(words: &str, queued: bool) -> Worked {
    Worked::Failed {
        words: words.into(),
        queued,
    }
}

#[tokio::test(start_paused = true)]
async fn a_rebuild_that_has_begun_is_gone_on_with_and_not_begun_again() {
    let fake = Fake::new(
        operation("rebuild-projection-group"),
        vec![
            (Called::Held, 0),
            (Called::Begun, 1),
            (Called::Held, 20),
            (Called::Done, 1),
        ],
    );
    assert_eq!(fake.worked().await, Worked::Succeeded);
    assert_eq!(
        fake.log(),
        [
            KEPT,
            "rebuild 0 begun false",
            "rebuild 0 begun false",
            "rebuild 0 begun true",
            "rebuild 0 begun true",
            DONE
        ]
    );
    assert_eq!(fake.worked().await, Worked::Nothing);
}

#[tokio::test(start_paused = true)]
async fn a_whole_context_is_rebuilt_group_by_group() {
    let calls = vec![(Called::Begun, 0), (Called::Done, 0), (Called::Done, 0)];
    let fake = Fake::new(operation("rebuild-context"), calls);
    assert_eq!(fake.worked().await, Worked::Succeeded);
    assert_eq!(
        fake.log()[1..4],
        [
            "rebuild 0 begun false",
            "rebuild 0 begun true",
            "rebuild 1 begun false"
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn a_group_that_stays_held_sends_the_operation_back_to_the_queue() {
    let fake = Fake::new(operation("retry-blocked-stream"), vec![(Called::Held, 0)]);
    let words = "Projection runner lease 'projection-group:0' is already active.";
    assert_eq!(fake.worked().await, failed(words, true));
    assert_eq!(fake.start.elapsed(), LIMITS.patience);
    let log = fake.log();
    assert_eq!(log[1], "retry 0 items:catalog:v1 catalog.item-1");
    let last = format!(r#"fail {{"message":"{words}"}} again true refund false"#);
    assert_eq!(log.last(), Some(&last));
}

#[tokio::test(start_paused = true)]
async fn a_failure_ends_it_unless_it_was_a_passing_one() {
    for (passing, attempt, again) in [(false, 1, false), (true, 4, true), (true, 5, false)] {
        let words = "Native projection stream retry failed on its host.";
        let called = Called::Failed {
            words: words.into(),
            passing,
        };
        let operation = Operation {
            attempt,
            ..operation("retry-blocked-stream")
        };
        let fake = Fake::new(operation, vec![(called, 0)]);
        assert_eq!(fake.worked().await, failed(words, again));
    }
}

#[tokio::test(start_paused = true)]
async fn what_this_host_does_not_know_is_refused_in_the_typescript_words() {
    let of = |context: &str, kind: &str| Operation {
        context: context.into(),
        key: Some("other".into()),
        ..operation(kind)
    };
    let nameless = Operation {
        projection: Some(String::new()),
        ..operation("rebuild-projection-group")
    };
    for (operation, words) in [
        (
            of("other", "rebuild-projection-group"),
            "Runtime is missing projection group 'items' for context 'other'.",
        ),
        (
            of("other", "rebuild-context"),
            "Runtime is missing projection groups for context 'other'.",
        ),
        (
            of("catalog", "retry-blocked-stream"),
            "Runtime is missing subscription runner 'other'.",
        ),
        (
            of("catalog", "replay-stream"),
            "Projection operation kind 'replay-stream' is not implemented.",
        ),
        (
            nameless,
            "Projection operation 'op' is missing 'projectionName'.",
        ),
    ] {
        let fake = Fake::new(operation, vec![(Called::Done, 0)]);
        assert_eq!(fake.worked().await, failed(words, false));
        assert!(!fake.log().iter().any(|line| line.contains("0 ")));
    }
}

#[tokio::test(start_paused = true)]
async fn a_cancel_ends_it_between_two_calls() {
    let mut fake = Fake::new(
        operation("rebuild-projection-group"),
        vec![(Called::Begun, 3)],
    );
    fake.cancelled = Some(Duration::from_secs(4));
    assert_eq!(fake.worked().await, Worked::Cancelled);
    let log = fake.log();
    assert_eq!(log.len(), 4, "{log:?}");
    assert_eq!(
        log[3],
        r#"end {"message":"Projection operation 'op' was cancelled.","state":"cancelled"}"#
    );
}

#[tokio::test(start_paused = true)]
async fn the_claim_is_renewed_for_as_long_as_the_work_goes_on() {
    let calls = vec![(Called::Begun, 100), (Called::Done, 0)];
    let fake = Fake::new(operation("rebuild-projection-group"), calls);
    assert_eq!(fake.worked().await, Worked::Succeeded);
    let kept = fake.log().iter().filter(|line| *line == KEPT).count();
    assert_eq!(kept, 4);
}

#[tokio::test(start_paused = true)]
async fn a_lost_claim_ends_the_work_at_once() {
    for (renewal, ends) in [(Ok(false), false), (Err(Cause::Connect), true)] {
        let mut fake = Fake::new(operation("retry-blocked-stream"), vec![(Called::Done, 500)]);
        fake.renewals = Cell::new((2, renewal));
        fake.ends = ends;
        let words = "Native projection stream retry stopped.";
        assert_eq!(fake.worked().await, failed(words, ends));
        assert_eq!(fake.start.elapsed(), Duration::from_secs(60));
    }
}

#[tokio::test(start_paused = true)]
async fn each_kind_has_its_own_time() {
    for (kind, seconds) in [("retry-blocked-stream", 600), ("rebuild-context", 7_200)] {
        let fake = Fake::new(operation(kind), vec![(Called::Done, 10_000)]);
        let words =
            format!("Projection operation 'op' timed out after {seconds}000ms and was aborted.");
        assert_eq!(fake.worked().await, failed(&words, true));
        assert_eq!(fake.start.elapsed(), Duration::from_secs(seconds));
    }
}

#[tokio::test(start_paused = true)]
async fn a_worker_that_stops_gives_it_back_without_an_attempt() {
    let last = Operation {
        attempt: 5,
        ..operation("rebuild-projection-group")
    };
    let fake = Fake::new(last, vec![(Called::Begun, 50)]);
    let stop = sleep(Duration::from_secs(7));
    let worked = work(&fake, &fake, &LIMITS, stop).await.unwrap();
    let words = "Native projection group rebuild stopped.";
    assert_eq!(worked, failed(words, true));
    assert_eq!(fake.start.elapsed(), Duration::from_secs(7));
    let last = format!(r#"fail {{"message":"{words}"}} again true refund true"#);
    assert_eq!(fake.log().last(), Some(&last));
}

#[tokio::test(start_paused = true)]
async fn work_whose_end_was_not_recorded_is_not_told_as_done() {
    let mut fake = Fake::new(operation("retry-blocked-stream"), vec![(Called::Done, 0)]);
    fake.ends = false;
    let words = "Projection operation 'op' claim was lost before the status update completed.";
    assert_eq!(fake.worked().await, failed(words, false));
}
