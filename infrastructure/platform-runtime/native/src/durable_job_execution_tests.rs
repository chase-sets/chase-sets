use std::cell::Cell;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use crate::{DurableJobProgressCheckpoint, DurableJobProgressOptions};

use super::*;

const CLAIM: DurableJobClaim<'static> = DurableJobClaim {
    job_id: "job-original",
    owner_id: "worker-original",
    ttl_ms: 1_501,
};

#[derive(Debug, Eq, PartialEq)]
enum Call {
    Renew,
    Progress(u32, Option<Option<u32>>),
}

struct Store {
    calls: Vec<Call>,
    renewed: Result<bool, &'static str>,
    updated: Result<bool, &'static str>,
}

impl DurableJobClaimStore<u32, u32> for Store {
    type Error = &'static str;

    async fn renew_claim(&mut self, claim: DurableJobClaim<'_>) -> Result<bool, Self::Error> {
        assert_eq!(claim, CLAIM);
        self.calls.push(Call::Renew);
        self.renewed
    }

    async fn update_progress(
        &mut self,
        claim: DurableJobClaim<'_>,
        progress: &u32,
        result: Option<Option<&u32>>,
    ) -> Result<bool, Self::Error> {
        assert_eq!(claim, CLAIM);
        self.calls.push(Call::Progress(
            *progress,
            result.map(|value| value.copied()),
        ));
        self.updated
    }
}

fn ready<T>(operation: impl Future<Output = T>) -> T {
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("in-memory claim store must not block"),
    }
}

#[test]
fn a_lost_lease_precedes_cancellation_and_neither_attempts_a_store_write() {
    let mut store = Store {
        calls: vec![],
        renewed: Ok(true),
        updated: Ok(true),
    };
    let lease_lost = Cell::new(true);
    let cancellation_checks = Cell::new(0);
    let mut context = DurableJobExecutionContext::new(
        CLAIM,
        &mut store,
        || {
            if lease_lost.get() {
                Err("lease lost")
            } else {
                Ok(())
            }
        },
        || {
            cancellation_checks.set(cancellation_checks.get() + 1);
            true
        },
    );
    assert_eq!(
        ready(context.renew()),
        Err(DurableJobExecutionError::Lease("lease lost"))
    );
    assert_eq!(cancellation_checks.get(), 0);
    lease_lost.set(false);
    assert_eq!(
        ready(context.checkpoint_progress(&1, None)),
        Err(DurableJobExecutionError::Cancelled)
    );
    assert_eq!(cancellation_checks.get(), 1);
    assert!(store.calls.is_empty());
}

#[test]
fn the_coordinator_keeps_claim_identity_and_propagates_a_refused_renewal() {
    let mut store = Store {
        calls: vec![],
        renewed: Ok(false),
        updated: Ok(true),
    };
    let mut context =
        DurableJobExecutionContext::new(CLAIM, &mut store, || Ok::<_, ()>(()), || false);
    let mut coordinator = DurableJobProgressCheckpoint::new(DurableJobProgressOptions {
        min_renew_interval_ms: 20.0,
        ..DurableJobProgressOptions::default()
    });
    assert_eq!(
        ready(coordinator.checkpoint(&mut context, &1, None, Some(1.0), false, || 100.0)),
        Ok(())
    );
    assert_eq!(
        ready(coordinator.checkpoint(&mut context, &2, None, Some(2.0), false, || 119.0)),
        Ok(())
    );
    for now in [120.0, 121.0] {
        assert_eq!(
            ready(coordinator.checkpoint(&mut context, &2, None, Some(2.0), false, || now)),
            Err(DurableJobExecutionError::ClaimLost)
        );
    }
    assert_eq!(
        store.calls,
        [Call::Progress(1, None), Call::Renew, Call::Renew]
    );
}

#[test]
fn progress_forwards_explicit_null_and_keeps_store_error_distinct_from_claim_loss() {
    for (updated, expected) in [
        (Ok(false), DurableJobExecutionError::ClaimLost),
        (
            Err("append failed"),
            DurableJobExecutionError::Store("append failed"),
        ),
    ] {
        let mut store = Store {
            calls: vec![],
            renewed: Ok(true),
            updated,
        };
        let mut context =
            DurableJobExecutionContext::new(CLAIM, &mut store, || Ok::<_, ()>(()), || false);
        let mut coordinator =
            DurableJobProgressCheckpoint::new(DurableJobProgressOptions::default());
        assert_eq!(
            ready(coordinator.flush(&mut context, &7, Some(None), Some(7.0), || 100.0)),
            Err(expected)
        );
        assert_eq!(store.calls, [Call::Progress(7, Some(None))]);
    }
}
