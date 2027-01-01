use super::*;
use crate::leased::Pace;
use chase_sets_platform_runtime::{RunnerStatusBindings, WorkerLeaseRow, WorkerLeaseStore};
use chase_sets_projection_schedule::{
    Cause, Failure,
    operations::{Called, Failed, Operation},
};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashSet, VecDeque},
};
use tokio::time::{Instant, sleep};

/// The control plane in memory, and a host whose calls all take as long.
#[derive(Default)]
pub(crate) struct Fake {
    due: RefCell<VecDeque<Operation>>,
    unreadable: Cell<bool>,
    looks: RefCell<Vec<u64>>,
    fails: Cell<bool>,
    takes: Cell<Duration>,
    pub(crate) elsewhere: RefCell<HashSet<String>>,
    pub(crate) held: RefCell<Vec<String>>,
    /// No renewal of a lease is accepted any more.
    pub(crate) loses: Cell<bool>,
    pub(crate) lines: RefCell<Vec<(String, &'static str, Option<String>)>>,
    given_back: RefCell<Vec<Failed>>,
}

fn operation(id: &str) -> Operation {
    Operation {
        id: id.into(),
        kind: "rebuild-projection-group".into(),
        context: "catalog".into(),
        projection: Some("items".into()),
        key: None,
        stream: None,
        token: 1,
        attempt: 1,
        progress: json!({}),
    }
}

impl WorkerLeaseStore for Fake {
    type Error = Failure;

    async fn acquire(
        &self,
        _: &'static str,
        [name, owner, _]: [&str; 3],
        metadata: &Value,
    ) -> Result<Option<WorkerLeaseRow>, Failure> {
        assert_eq!(metadata, &json!({ "runnerKind": "job" }));
        if self.elsewhere.borrow().contains(name) {
            return Ok(None);
        }
        self.held.borrow_mut().push(name.into());
        Ok(Some(WorkerLeaseRow {
            lease_name: name.into(),
            owner_id: owner.into(),
            fencing_token: 7,
            expires_at_ms: 0,
        }))
    }

    async fn renew(&self, _: &str, _: [&str; 2], _: i64, _: &str) -> Result<u64, Failure> {
        Ok(u64::from(!self.loses.get()))
    }

    async fn release(&self, _: &str, [name, _]: [&str; 2], _: i64) -> Result<(), Failure> {
        self.held.borrow_mut().retain(|held| held != name);
        Ok(())
    }
}

impl Board for Fake {
    type Leases = Self;

    fn leases(&self) -> &Self {
        self
    }

    async fn record(&self, _: &str, row: RunnerStatusBindings<'_>) -> Result<u64, Failure> {
        assert_eq!((row.runner_kind, row.fencing_token), ("job", 7));
        self.lines.borrow_mut().push((
            row.runner_name.into(),
            row.state,
            row.last_error.map(Into::into),
        ));
        Ok(1)
    }
}

/// The requests, and when the looks for them began.
struct Requests<'a>(&'a Fake, Instant);

impl Store for Requests<'_> {
    async fn claim(&self) -> Result<Option<Operation>, Failure> {
        let Self(fake, began) = self;
        fake.looks.borrow_mut().push(began.elapsed().as_secs());
        if fake.unreadable.get() {
            return Err(Cause::Connect.into());
        }
        Ok(fake.due.borrow_mut().pop_front())
    }

    async fn keep(&self, _: &Operation, _: &Value) -> Result<bool, Failure> {
        Ok(true)
    }

    async fn end(&self, _: &Operation, _: &Value) -> Result<bool, Failure> {
        Ok(true)
    }

    async fn fail(&self, _: &Operation, failed: &Failed) -> Result<bool, Failure> {
        self.0.given_back.borrow_mut().push(failed.clone());
        Ok(true)
    }

    async fn state(&self, _: &str) -> Result<Option<String>, Failure> {
        Ok(Some("running".into()))
    }
}

impl Groups for Fake {
    fn named(&self, _: &str, _: &str) -> Option<usize> {
        Some(0)
    }

    fn of(&self, _: &str) -> Vec<usize> {
        vec![0]
    }

    fn reading(&self, _: &str) -> Option<usize> {
        Some(0)
    }

    fn lease(&self, _: usize) -> String {
        String::new()
    }

    async fn rebuild(&self, _: usize, _: bool) -> Called {
        sleep(self.takes.get()).await;
        match self.fails.get() {
            true => Called::Failed {
                words: "It failed.".into(),
                passing: false,
            },
            false => Called::Done,
        }
    }

    async fn retry(&self, _: usize, _: &str, _: &str) -> Called {
        Called::Done
    }
}

/// Serves for so many seconds, and says what it told.
async fn served(fake: &Fake, count: usize, seconds: u64) -> Vec<(String, Worked)> {
    let store = Requests(fake, Instant::now());
    let runners = Runners {
        leased: Leased {
            board: fake,
            owner: "worker-1",
            pace: Pace {
                poll: Duration::from_secs(1),
                ttl_ms: 30_000,
                renew_ms: 10_000,
            },
        },
        store: &store,
        groups: fake,
        limits: Limits {
            claim: Duration::from_secs(120),
            renew: Duration::from_secs(30),
            retry: Duration::from_secs(600),
            rebuild: Duration::from_secs(7_200),
            attempts: 5,
            first_wait: Duration::from_secs(30),
            longest_wait: Duration::from_secs(600),
            patience: Duration::from_secs(15),
        },
    };
    let stop = watch::Sender::new(false);
    let told = RefCell::new(Vec::new());
    let tell = |name: &str, worked: &Worked| told.borrow_mut().push((name.into(), worked.clone()));
    let stops = async {
        sleep(Duration::from_secs(seconds)).await;
        stop.send_replace(true);
    };
    tokio::join!(runners.serve(count, stop.subscribe(), &tell), stops);
    assert!(fake.held.borrow().is_empty(), "a lease was not given back");
    told.into_inner()
}

#[tokio::test(start_paused = true)]
async fn they_work_side_by_side_and_go_on_without_a_pause() {
    let fake = Fake::default();
    fake.takes.set(Duration::from_secs(10));
    fake.due
        .replace(["a", "b", "c"].map(operation).into_iter().collect());
    let told = served(&fake, 2, 30).await;
    let names: Vec<&str> = told.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names.len(), 3);
    assert!(names.contains(&"projection-operations"));
    assert!(names.contains(&"projection-operations-2"));
    assert!(told.iter().all(|(_, worked)| *worked == Worked::Succeeded));
    // Two at once, then the third and the first idle look, each second after that.
    assert_eq!(fake.looks.borrow()[..4], [0, 0, 10, 10]);
}

#[tokio::test(start_paused = true)]
async fn one_that_another_worker_has_is_asked_for_again() {
    let fake = Fake::default();
    fake.elsewhere
        .borrow_mut()
        .insert("job:projection-operations".into());
    fake.due.borrow_mut().push_back(operation("a"));
    assert!(served(&fake, 1, 5).await.is_empty());
    assert!(fake.looks.borrow().is_empty());
    fake.elsewhere.borrow_mut().clear();
    assert_eq!(served(&fake, 1, 5).await.len(), 1);
}

#[tokio::test(start_paused = true)]
async fn after_a_failure_it_looks_later_each_time() {
    let fake = Fake::default();
    fake.fails.set(true);
    fake.due
        .replace(["a", "b"].map(operation).into_iter().collect());
    let told = served(&fake, 1, 16).await;
    assert_eq!(told.len(), 2);
    assert_eq!(fake.looks.borrow()[..3], [0, 5, 15]);
    let failed = (
        "projection-operations".into(),
        "error",
        Some("It failed.".into()),
    );
    assert!(fake.lines.borrow().contains(&failed));

    let fake = Fake::default();
    fake.unreadable.set(true);
    assert!(served(&fake, 1, 100).await.is_empty());
    assert_eq!(*fake.looks.borrow(), [0, 5, 15, 35, 65, 95]);
}

#[tokio::test(start_paused = true)]
async fn a_stop_gives_back_what_is_under_way() {
    let fake = Fake::default();
    fake.takes.set(Duration::from_secs(600));
    fake.due.borrow_mut().push_back(operation("a"));
    let began = Instant::now();
    let told = served(&fake, 1, 20).await;
    assert_eq!(began.elapsed(), Duration::from_secs(20));
    assert!(matches!(&told[0].1, Worked::Failed { queued: true, .. }));
    let given_back = fake.given_back.borrow();
    assert!(given_back[0].again && given_back[0].refund);
    let lines = fake.lines.borrow();
    assert!(lines.iter().all(|(_, state, _)| *state != "error"));
}

#[tokio::test(start_paused = true)]
async fn an_operation_goes_on_under_its_own_claim_when_the_lease_is_lost() {
    let fake = Fake::default();
    fake.takes.set(Duration::from_secs(60));
    fake.loses.set(true);
    fake.due.borrow_mut().push_back(operation("a"));
    let told = served(&fake, 1, 70).await;
    assert_eq!(told.len(), 1);
    assert_eq!(told[0].1, Worked::Succeeded);
}
