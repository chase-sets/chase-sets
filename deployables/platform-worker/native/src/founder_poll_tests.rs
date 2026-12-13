use std::{
    cell::{Cell, RefCell},
    future::Future,
    pin::pin,
    task::{Context, Waker},
};

use chase_sets_bounded_context_runtime::{AppliedSubscriptionPage, IdleCheckpointResult};
use chase_sets_platform_runtime::{WorkerLeaseRequest, WorkerLeaseRow};

use crate::FOUNDER_REPLAY_LEASE_NAME;

use super::*;

fn lease() -> HeldWorkerLease {
    let mut future = pin!(HeldWorkerLease::acquire(
        WorkerLeaseRequest {
            lease_name: FOUNDER_REPLAY_LEASE_NAME,
            owner_id: "worker-test",
            ttl_ms: 30,
            metadata: None,
        },
        || 0,
        async |_, [name, owner, _], _| Ok::<_, ()>(Some(WorkerLeaseRow {
            lease_name: name.into(),
            owner_id: owner.into(),
            fencing_token: 9_007_199_254_740_993,
            expires_at_ms: 30,
        }))
    ));
    let Poll::Ready(Ok(Some(lease))) = future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        panic!("fixture lease acquisition must complete");
    };
    lease
}

fn applied(processed: u64, position: i64) -> FounderPassResult {
    FounderPassResult::Applied(AppliedSubscriptionPage {
        processed,
        checkpoint_before_pass: 0,
        last_global_position: position,
        last_checkpointed_global_position: position,
        cascade_in_progress: false,
    })
}

#[test]
fn only_a_productive_advance_certifies_the_incumbents_logical_horizon() {
    let lease_active = || true;
    let candidate = |processed, before, logical| {
        FounderCheckpointReady::from_pass(
            &FounderPassResult::Applied(AppliedSubscriptionPage {
                processed,
                checkpoint_before_pass: before,
                last_global_position: logical,
                last_checkpointed_global_position: 9_007_199_254_740_993,
                cascade_in_progress: false,
            }),
            &lease_active,
        )
    };
    let durable = 9_007_199_254_740_993;
    assert!(candidate(1, durable, durable).is_none());
    assert!(candidate(0, durable, durable + 1).is_none());
    let ready = candidate(1, durable - 1, durable + 1).unwrap();
    assert_eq!(ready.ready_position(), durable + 1);
}

#[test]
fn the_scheduler_can_decline_acquired_work_before_any_pass() {
    let lease = lease();
    let wake = FounderWakeHandoff::new(30);
    let mut future = pin!(poll_passes(
        &lease,
        &wake,
        || 0,
        |boundary| {
            assert_eq!(boundary, FounderPollBoundary::Acquired);
            FounderPollDecision::Yield
        },
        async |_| -> (Result<_, ()>, FounderPassDisposition) {
            panic!("parked worker must not read or write")
        },
    ));
    assert_eq!(
        future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop())),
        Poll::Ready(FounderPollReport {
            completed_passes: 0,
            processed: 0,
            last_completed: None,
            stop: FounderPollStop::Yielded,
        })
    );
}

#[test]
fn reselected_productive_passes_share_one_fence_until_a_wake_requests_yield() {
    let lease = lease();
    let boundaries = RefCell::new(Vec::new());
    let passes = Cell::new(0);
    let now = Cell::new(0);
    let wake = FounderWakeHandoff::new(30);
    let _session = wake.begin(30).unwrap();
    let mut future = pin!(poll_passes(
        &lease,
        &wake,
        || now.get(),
        |boundary| {
            boundaries.borrow_mut().push(boundary);
            FounderPollDecision::Run
        },
        async |held| {
            assert_eq!(held.receipt().fencing_token, 9_007_199_254_740_993);
            passes.set(passes.get() + 1);
            (
                Ok::<_, ()>(applied(2, 10 + passes.get())),
                FounderPassDisposition::Ready,
            )
        },
    ));
    let mut cx = Context::from_waker(Waker::noop());
    assert_eq!(future.as_mut().poll(&mut cx), Poll::Pending);
    assert_eq!(passes.get(), 1);
    assert_eq!(future.as_mut().poll(&mut cx), Poll::Pending);
    assert_eq!(passes.get(), 2);
    now.set(1);
    assert_eq!(
        wake.request(
            ProjectionWakeDemand {
                intent_id: "between",
                required_position: 15
            },
            30,
            now.get()
        ),
        WakeHandoffRequest::Parked
    );
    assert_eq!(
        future.as_mut().poll(&mut cx),
        Poll::Ready(FounderPollReport {
            completed_passes: 2,
            processed: 4,
            last_completed: Some(applied(2, 12)),
            stop: FounderPollStop::WakeHandoff,
        })
    );
    assert_eq!(
        *boundaries.borrow(),
        [
            FounderPollBoundary::Acquired,
            FounderPollBoundary::Productive { processed: 2 }
        ]
    );
}

#[test]
fn idle_empty_page_zero_processed_page_and_failure_do_not_reschedule() {
    for result in [
        Ok(FounderPassResult::Idle(IdleCheckpointResult {
            last_global_position: 13,
            checkpoint_persisted: true,
        })),
        Ok(applied(0, 13)),
        Err("query failed"),
    ] {
        let (last_completed, stop) = match &result {
            Ok(FounderPassResult::Idle(_)) => (
                Some(FounderPassResult::Idle(IdleCheckpointResult {
                    last_global_position: 13,
                    checkpoint_persisted: true,
                })),
                FounderPollStop::Idle,
            ),
            Ok(_) => (Some(applied(0, 13)), FounderPollStop::Idle),
            Err(_) => (None, FounderPollStop::Failed("query failed")),
        };
        let result = Cell::new(Some(result));
        let lease = lease();
        let wake = FounderWakeHandoff::new(30);
        let mut future = pin!(poll_passes(
            &lease,
            &wake,
            || 0,
            |boundary| {
                assert_eq!(boundary, FounderPollBoundary::Acquired);
                FounderPollDecision::Run
            },
            async |_| (
                result.take().expect("no second pass"),
                FounderPassDisposition::Ready
            ),
        ));
        assert_eq!(
            future
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop())),
            Poll::Ready(FounderPollReport {
                completed_passes: u64::from(last_completed.is_some()),
                processed: 0,
                last_completed,
                stop,
            })
        );
    }
}

#[test]
fn a_fence_closed_between_passes_prevents_reselection_and_work() {
    let lease = lease();
    let wake = FounderWakeHandoff::new(30);
    let mut future = pin!(poll_passes(
        &lease,
        &wake,
        || 0,
        |boundary| {
            assert_eq!(boundary, FounderPollBoundary::Acquired);
            FounderPollDecision::Run
        },
        async |_| (Ok::<_, ()>(applied(1, 19)), FounderPassDisposition::Ready),
    ));
    let mut cx = Context::from_waker(Waker::noop());
    assert_eq!(future.as_mut().poll(&mut cx), Poll::Pending);
    lease.stop();
    assert_eq!(
        future.as_mut().poll(&mut cx),
        Poll::Ready(FounderPollReport {
            completed_passes: 1,
            processed: 1,
            last_completed: Some(applied(1, 19)),
            stop: FounderPollStop::LeaseClosed,
        })
    );
}
