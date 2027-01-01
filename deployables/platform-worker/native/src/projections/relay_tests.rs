use super::*;
use chase_sets_projection_schedule::Cause;
use serde_json::Value;
use std::cell::RefCell;

/// The databases in memory, and when what was done with them, in seconds.
struct Fake {
    began: Instant,
    /// Until when another worker has the lease.
    elsewhere: u64,
    /// From when on no renewal is accepted.
    loses: u64,
    /// Whether a cursor is found to be still this worker's to move.
    keeps: bool,
    ends: Cell<Option<i64>>,
    /// How long a listener lasts, if it can listen at all.
    lasts: Option<u64>,
    log: RefCell<Vec<(u64, String)>>,
}

impl Fake {
    fn new() -> Self {
        Self {
            began: Instant::now(),
            elsewhere: 0,
            loses: u64::MAX,
            keeps: true,
            ends: Cell::new(Some(5)),
            lasts: Some(u64::MAX / 1_000),
            log: RefCell::default(),
        }
    }

    fn at(&self) -> u64 {
        self.began.elapsed().as_secs()
    }

    fn note(&self, what: impl Into<String>) {
        self.log.borrow_mut().push((self.at(), what.into()));
    }

    /// When this was done.
    fn when(&self, what: &str) -> Vec<u64> {
        let log = self.log.borrow();
        let found = log.iter().filter(|(_, noted)| noted == what);
        found.map(|(at, _)| *at).collect()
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
        assert_eq!(name, "projection-wake-relay:active");
        let sources = json!(["catalog", "pricing"]);
        let told = json!({ "kind": "projection-wake-relay", "sourceContextNames": sources });
        assert_eq!(metadata, &told);
        self.note("asked");
        let row = WorkerLeaseRow {
            lease_name: name.into(),
            owner_id: owner.into(),
            fencing_token: 7,
            expires_at_ms: 0,
        };
        Ok((self.at() >= self.elsewhere).then_some(row))
    }

    async fn renew(&self, _: &str, _: [&str; 2], _: i64, _: &str) -> Result<u64, Failure> {
        Ok(u64::from(self.at() < self.loses))
    }

    async fn release(&self, _: &str, _: [&str; 2], _: i64) -> Result<(), Failure> {
        self.note("released");
        Ok(())
    }
}

impl Sources for Fake {
    async fn listen(&self, url: &str, heard: &dyn Fn(&[Commit])) -> Failure {
        assert_eq!(url, "listener");
        self.note("listens");
        if let Some(lasts) = self.lasts {
            heard(&[]);
            sleep(Duration::from_secs(lasts)).await;
        }
        Cause::Connect.into()
    }

    async fn end(&self, source: &str) -> Result<Option<i64>, Failure> {
        match source {
            "catalog" => Ok(self.ends.get()),
            _ => Err(Cause::Connect.into()),
        }
    }

    async fn keep(&self, lease: &WorkerLeaseRow, source: &str, to: i64) -> Result<bool, Failure> {
        assert_eq!((lease.fencing_token, source), (7, "catalog"));
        self.note(format!("kept {to}"));
        Ok(self.keeps)
    }
}

async fn relays(fake: &Fake, seconds: u64) {
    let relay = Relay {
        leases: fake,
        databases: fake,
        owner: "worker-1",
        pace: Pace {
            poll: Duration::from_secs(1),
            ttl_ms: 30_000,
            renew_ms: 10_000,
        },
        standby: Duration::from_secs(15),
        backoff: [5, 60].map(Duration::from_secs),
        sources: vec![
            Source {
                name: "catalog",
                listener: Some("listener"),
            },
            Source {
                name: "pricing",
                listener: None,
            },
        ],
    };
    let stop = watch::Sender::new(false);
    let stops = async {
        sleep(Duration::from_secs(seconds)).await;
        stop.send_replace(true);
    };
    let look = |source: &str, _: &[Commit]| fake.note(format!("looks at {source}"));
    tokio::join!(relay.serve(stop.subscribe(), look), stops);
}

#[tokio::test(start_paused = true)]
async fn it_tells_the_schedule_and_keeps_the_cursors_of_what_can_be_read() {
    let fake = Fake::new();
    let appends = async {
        sleep(Duration::from_secs(70)).await;
        // An append under way keeps the cursor where it is, and the source is asked again soon.
        fake.ends.set(None);
        sleep(Duration::from_secs(62)).await;
        fake.ends.set(Some(9));
    };
    tokio::join!(relays(&fake, 200), appends);
    assert_eq!(fake.when("looks at catalog"), [0]);
    assert!(fake.when("looks at pricing").is_empty());
    assert_eq!(fake.when("kept 5"), [0]);
    assert_eq!(fake.when("kept 9"), [135]);
    assert_eq!(fake.when("released"), [200]);
}

#[tokio::test(start_paused = true)]
async fn another_worker_s_relay_is_asked_for_now_and_then() {
    let fake = Fake {
        elsewhere: 40,
        ..Fake::new()
    };
    relays(&fake, 60).await;
    assert_eq!(fake.when("asked"), [0, 15, 30, 45]);
    assert_eq!(fake.when("listens"), [45]);
}

#[tokio::test(start_paused = true)]
async fn a_lost_lease_ends_it_until_it_has_another() {
    let fake = Fake {
        loses: 65,
        ..Fake::new()
    };
    fake.ends.set(None);
    relays(&fake, 100).await;
    let asked = fake.when("asked");
    // The fake lets no later lease be renewed either, so each ends again.
    assert!((75..=77).contains(&asked[1]), "{asked:?}");
}

#[tokio::test(start_paused = true)]
async fn a_cursor_that_is_another_worker_s_ends_it_too() {
    let fake = Fake {
        keeps: false,
        ..Fake::new()
    };
    relays(&fake, 12).await;
    assert_eq!(fake.when("kept 5"), [0, 5, 10]);
    assert_eq!(fake.when("listens"), [0, 5, 10]);
    assert_eq!(fake.when("released"), [0, 5, 10]);
}

#[tokio::test(start_paused = true)]
async fn a_listener_that_ends_is_begun_again_and_soon_if_it_had_listened() {
    let fake = Fake {
        lasts: Some(10),
        ..Fake::new()
    };
    relays(&fake, 40).await;
    assert_eq!(fake.when("listens"), [0, 11, 22, 33]);
    // Each look may find what was committed in between.
    assert_eq!(fake.when("looks at catalog"), [0, 11, 22, 33]);
    let fake = Fake {
        lasts: None,
        ..Fake::new()
    };
    relays(&fake, 200).await;
    assert_eq!(fake.when("listens"), [0, 2, 6, 14, 30, 62, 122, 182]);
}
