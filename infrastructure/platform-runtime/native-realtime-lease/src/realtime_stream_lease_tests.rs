use super::*;
use std::collections::VecDeque;
use std::task::{Context, Poll, Waker};

#[path = "realtime_stream_lifecycle_tests.rs"]
mod lifecycle_tests;

const KEY: &str = "google-shopping:synthetic-account";
const SCOPED: &str = "connection:google-shopping:synthetic-account";
const ID: &str = "host-generated-lease-id";

type Step = (Command<'static>, Result<Reply, &'static str>);

struct Session {
    expected: VecDeque<Step>,
    drained: bool,
    leave_undrained_after_commit: bool,
}

impl Session {
    fn new(expected: impl IntoIterator<Item = Step>) -> Self {
        Self {
            expected: expected.into_iter().collect(),
            drained: true,
            leave_undrained_after_commit: false,
        }
    }
}

impl LeaseSession for Session {
    type Error = &'static str;

    fn drained(&self) -> bool {
        self.drained
    }

    async fn execute(&mut self, command: Command<'_>) -> Result<Reply, Self::Error> {
        let (expected, result) = self
            .expected
            .pop_front()
            .expect("unexpected lease statement");
        assert_eq!(command, expected);
        match (&command, &result) {
            (Command::Begin, _) => {
                assert!(self.drained);
                self.drained = false;
            }
            (Command::Commit, Ok(Reply::Done)) => self.drained = !self.leave_undrained_after_commit,
            (Command::Rollback, Ok(Reply::Done)) => self.drained = true,
            (Command::Renew { .. } | Command::Release(_), _) => assert!(self.drained),
            _ => assert!(!self.drained),
        }
        result
    }
}

fn nz(value: u32) -> NonZeroU32 {
    NonZeroU32::new(value).unwrap()
}

fn limits() -> Limits {
    Limits {
        global: nz(10),
        per_connection: nz(2),
        ttl_ms: nz(30_000),
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(output) => output,
        Poll::Pending => panic!("recording PostgreSQL session must not block"),
    }
}

fn counters(global: i32, local: i32) -> Vec<CounterRow> {
    vec![
        CounterRow {
            counter_key: SCOPED.into(),
            active_count: local,
        },
        CounterRow {
            counter_key: GLOBAL.into(),
            active_count: global,
        },
    ]
}

fn locks(rows: Vec<CounterRow>) -> [Step; 4] {
    [
        (Command::Begin, Ok(Reply::Done)),
        (Command::LockCounters, Ok(Reply::Done)),
        (Command::CleanupExpired, Ok(Reply::Done)),
        (
            Command::CountLeases([GLOBAL, SCOPED]),
            Ok(Reply::Counters(rows)),
        ),
    ]
}

fn released() -> [Step; 5] {
    [
        (Command::Release(ID), Ok(Reply::Affected(1))),
        (Command::Begin, Ok(Reply::Done)),
        (Command::LockCounters, Ok(Reply::Done)),
        (Command::StoreCounters([GLOBAL, SCOPED]), Ok(Reply::Done)),
        (Command::Commit, Ok(Reply::Done)),
    ]
}

fn writes() -> [Step; 2] {
    [
        (
            Command::InsertLease {
                lease_id: ID,
                connection_key: KEY,
                ttl_ms: limits().ttl_ms,
            },
            Ok(Reply::Done),
        ),
        (
            Command::StoreCounters([GLOBAL, SCOPED]),
            Ok(Reply::Done),
        ),
    ]
}

fn owned_lease_cycle<S>(
    mut session: S,
    id: String,
    key: String,
) -> impl Future<Output = (S, u32, bool, bool)> + Send + 'static
where
    S: LeaseSession + 'static,
    S::Error: std::fmt::Debug,
{
    async move {
        let lease = acquire(&mut session, id, &key, limits())
            .await
            .unwrap()
            .unwrap();
        let count = lease.active_connection_count;
        let renewed = lease.renew(&mut session).await.unwrap();
        let renewed_after_expiry = lease.renew(&mut session).await.unwrap();
        lease.release(&mut session).await.unwrap();
        (session, count, renewed, renewed_after_expiry)
    }
}

#[test]
fn owned_task_uses_shared_keys_and_locks_before_expiry_then_commits_renewal_and_release() {
    let renew = || Command::Renew {
        lease_id: ID,
        ttl_ms: limits().ttl_ms,
    };
    let session = Session::new(
        locks(counters(4, 1))
            .into_iter()
            .chain(writes())
            .chain([
                (Command::Commit, Ok(Reply::Done)),
                (renew(), Ok(Reply::Affected(1))),
                (renew(), Ok(Reply::Affected(0))),
            ])
            .chain(released()),
    );
    let (session, count, renewed, renewed_after_expiry) =
        ready(owned_lease_cycle(session, ID.into(), KEY.into()));
    assert_eq!(count, 5);
    assert!(renewed);
    assert!(!renewed_after_expiry);
    assert!(session.drained && session.expected.is_empty());
}

#[test]
fn a_release_frees_the_place_before_it_stores_the_counters() {
    let admitted = || {
        locks(counters(4, 1))
            .into_iter()
            .chain(writes())
            .chain([(Command::Commit, Ok(Reply::Done))])
    };
    // Already removed by a cleanup, which stored the counters.
    let gone = vec![(Command::Release(ID), Ok(Reply::Affected(0)))];
    // The stored copy fails after the lease is gone: reported, and rolled back.
    let failed = vec![
        (Command::Release(ID), Ok(Reply::Affected(1))),
        (Command::Begin, Ok(Reply::Done)),
        (Command::LockCounters, Err("lock lost")),
        (Command::Rollback, Ok(Reply::Done)),
    ];
    for (steps, expected) in [
        (gone, Ok(())),
        (failed, Err(Failure::Operation("lock lost"))),
    ] {
        let mut session = Session::new(admitted().chain(steps));
        let lease = ready(acquire(&mut session, ID.into(), KEY, limits()))
            .unwrap()
            .unwrap();
        assert_eq!(ready(lease.release(&mut session)), expected);
        assert!(session.drained && session.expected.is_empty());
    }
}

#[test]
fn either_limit_rolls_back_without_recording_a_new_lease() {
    for counts in [counters(10, 1), counters(4, 2)] {
        let mut session = Session::new(
            locks(counts)
                .into_iter()
                .chain([(Command::Rollback, Ok(Reply::Done))]),
        );
        assert_eq!(
            ready(acquire(&mut session, ID.into(), KEY, limits())),
            Ok(None)
        );
        assert!(session.drained && session.expected.is_empty());
    }
}

#[test]
fn malformed_counters_cannot_grant_a_lease() {
    for rows in [vec![], counters(-1, 0), counters(2, 3)] {
        let mut session = Session::new(
            locks(rows)
                .into_iter()
                .chain([(Command::Rollback, Ok(Reply::Done))]),
        );
        assert_eq!(
            ready(acquire(&mut session, ID.into(), KEY, limits())),
            Err(AcquireError {
                cause: Failure::InvalidCounters,
                rollback_failure: None
            })
        );
        assert!(session.drained && session.expected.is_empty());
    }
}

#[test]
fn unconfirmed_commit_and_unconfirmed_drain_never_return_a_lease() {
    for (reply, expected) in [
        (
            Err("lost COMMIT reply"),
            Failure::Operation("lost COMMIT reply"),
        ),
        (Ok(Reply::Done), Failure::Undrained),
    ] {
        let mut session = Session::new(locks(counters(4, 1)).into_iter().chain(writes()).chain([
            (Command::Commit, reply),
            (Command::Rollback, Err("lost ROLLBACK reply")),
        ]));
        session.leave_undrained_after_commit = true;
        assert_eq!(
            ready(acquire(&mut session, ID.into(), KEY, limits())),
            Err(AcquireError {
                cause: expected,
                rollback_failure: Some(Failure::Operation("lost ROLLBACK reply"))
            })
        );
        assert!(!session.drained && session.expected.is_empty());
        assert_eq!(
            ready(acquire(&mut session, ID.into(), KEY, limits())),
            Err(AcquireError {
                cause: Failure::Undrained,
                rollback_failure: None
            })
        );
    }
}
