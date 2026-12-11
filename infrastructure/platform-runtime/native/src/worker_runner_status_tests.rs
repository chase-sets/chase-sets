use super::*;
use crate::{WorkerLeaseRequest, WorkerLeaseRow};
use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll},
};

const TOKEN: i64 = 9_007_199_254_740_993;

fn ready<T>(f: impl Future<Output = T>) -> T {
    match pin!(f).poll(&mut Context::from_waker(std::task::Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("synthetic transport completes without waiting"),
    }
}

fn lease(name: &str, ttl_ms: u64) -> HeldWorkerLease {
    ready(HeldWorkerLease::acquire(
        WorkerLeaseRequest {
            lease_name: name,
            owner_id: "worker-one",
            ttl_ms,
            metadata: None,
        },
        || 0,
        async |_, [lease_name, owner_id, _], _| {
            Ok::<_, ()>(Some(WorkerLeaseRow {
                lease_name: lease_name.into(),
                owner_id: owner_id.into(),
                fencing_token: TOKEN,
                expires_at_ms: i64::try_from(ttl_ms).unwrap(),
            }))
        },
    ))
    .unwrap()
    .unwrap()
}

fn publisher() -> WorkerRunnerStatus<'static> {
    WorkerRunnerStatus::new(
        "founder-runner",
        "projection-group",
        "founder-lease",
        DEFAULT_RUNNER_STATUS_HEARTBEAT_MS,
    )
}

#[test]
fn publishes_incumbent_statement_and_operator_state_trace() {
    use LeasedRunnerStatus::*;
    use RunnerStatusPublication::*;

    let held = lease("founder-lease", 120_000);
    let mut publisher = publisher();
    let mut writes = Vec::new();
    let incumbent = include_str!("../../control-plane.ts")
        .split_once("`INSERT INTO platform_runner_statuses (")
        .unwrap()
        .1
        .split_once('`')
        .unwrap()
        .0;
    let mut publish = |ms, status| {
        ready(publisher.publish(
            &held,
            || ms,
            status,
            async |sql, input| {
                assert!(sql.split_whitespace().eq(
                    format!("INSERT INTO platform_runner_statuses ({incumbent}").split_whitespace()
                ));
                assert_eq!(input.runner_name, "founder-runner");
                assert_eq!(input.runner_kind, "projection-group");
                assert_eq!(input.owner_id, "worker-one");
                assert_eq!(input.fencing_token, TOKEN);
                writes.push((
                    input.state,
                    input.last_processed,
                    input.last_error.map(str::to_owned),
                ));
                Ok::<_, ()>(1)
            },
        ))
        .unwrap()
    };

    assert_eq!(publish(1, Starting), Recorded);
    assert_eq!(publish(2, Starting), Unchanged);
    assert_eq!(publish(3, Completed { processed: 0 }), Recorded);
    assert_eq!(publish(4, Starting), Unchanged);
    assert_eq!(publish(60_002, Completed { processed: 0 }), Unchanged);
    assert_eq!(publish(60_003, Completed { processed: 0 }), Recorded);
    assert_eq!(publish(60_004, Completed { processed: 7 }), Recorded);
    assert_eq!(publish(60_005, Completed { processed: 7 }), Recorded);
    assert_eq!(
        publish(
            60_006,
            Degraded {
                processed: 0,
                message: "blocked stream"
            }
        ),
        Recorded
    );
    assert_eq!(
        publish(
            60_007,
            Degraded {
                processed: 0,
                message: "blocked stream"
            }
        ),
        Recorded
    );
    assert_eq!(
        publish(
            60_008,
            Failed {
                message: "transport failed"
            }
        ),
        Recorded
    );
    assert_eq!(publish(60_009, Starting), Recorded);
    assert_eq!(
        writes,
        [
            ("running", 0, None),
            ("caught-up", 0, None),
            ("caught-up", 0, None),
            ("running", 7, None),
            ("running", 7, None),
            ("degraded", 0, Some("blocked stream".into())),
            ("degraded", 0, Some("blocked stream".into())),
            ("error", 0, Some("transport failed".into())),
            ("running", 0, None),
        ]
    );
}

#[test]
fn refuses_to_write_after_lease_loss_or_with_wrong_lease_or_invalid_count() {
    use LeasedRunnerStatus::*;
    use RunnerStatusError::*;
    let mut publisher = publisher();
    let held = lease("founder-lease", 20);
    let wrong = lease("another-lease", 20);
    let never = async |_: &'static str, _: RunnerStatusBindings<'_>| -> Result<u64, ()> {
        panic!("refusal made a database call")
    };
    assert_eq!(
        ready(publisher.publish(&wrong, || 1, Starting, never)),
        Err(WrongLease)
    );
    assert_eq!(
        ready(publisher.publish(
            &held,
            || 1,
            Completed {
                processed: u64::MAX
            },
            never
        )),
        Err(ProcessedOutOfRange)
    );
    assert_eq!(
        ready(publisher.publish(&held, || 20, Starting, never)),
        Err(InactiveLease)
    );
    let held = lease("founder-lease", 20);
    held.stop();
    assert_eq!(
        ready(publisher.publish(&held, || 1, Starting, never)),
        Err(InactiveLease)
    );
}

#[test]
fn errors_do_not_advance_the_cache_and_a_fenced_noop_is_distinct() {
    let held = lease("founder-lease", 20);
    let mut publisher = publisher();
    let mut publish = |ms, result| {
        ready(publisher.publish(
            &held,
            || ms,
            LeasedRunnerStatus::Starting,
            async |_, _| result,
        ))
    };
    assert_eq!(
        publish(1, Err("database refused")),
        Err(RunnerStatusError::Execute("database refused"))
    );
    assert_eq!(publish(2, Ok(2)), Err(RunnerStatusError::UnexpectedRows(2)));
    assert_eq!(publish(3, Ok(0)), Ok(RunnerStatusPublication::Superseded));
    assert_eq!(
        publish(4, Err("must not be called")),
        Ok(RunnerStatusPublication::Unchanged)
    );
}
