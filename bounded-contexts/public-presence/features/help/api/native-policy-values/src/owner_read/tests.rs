use super::*;
use std::{
    cell::Cell,
    future::poll_fn,
    pin::pin,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    task::{Context, Poll, Waker},
};

const AT: &str = "2026-12-01T00:00:00.000Z";

#[derive(Default)]
struct Probe {
    calls: Mutex<Vec<(&'static str, &'static str)>>,
    ready: AtomicBool,
    stale: AtomicBool,
}

impl Probe {
    async fn window(
        &self,
        owner: &'static str,
        key: &'static str,
        at: &str,
    ) -> Result<FreshPolicyWindow, WindowUnavailable> {
        assert_eq!(at, AT);
        self.calls.lock().unwrap().push((owner, key));
        poll_fn(|_| {
            if self.ready.load(SeqCst) {
                Poll::Ready(Ok(FreshPolicyWindow {
                    resolved_at: if self.stale.load(SeqCst)
                        && key == SettlementPolicy::PayoutFee.key()
                    {
                        "2026-11-30T00:00:00.000Z".into()
                    } else {
                        at.into()
                    },
                    snapshot: Value::Null,
                }))
            } else {
                Poll::Pending
            }
        })
        .await
    }
}

impl OwnedPolicyWindows<CommercialTermsPolicy> for Probe {
    async fn fresh_window(
        &self,
        policy: CommercialTermsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, WindowUnavailable> {
        self.window("commercial", policy.key(), at).await
    }
}

impl OwnedPolicyWindows<SettlementPolicy> for Probe {
    async fn fresh_window(
        &self,
        policy: SettlementPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, WindowUnavailable> {
        self.window("settlement", policy.key(), at).await
    }
}

impl OwnedPolicyWindows<PlatformOperationsPolicy> for Probe {
    async fn fresh_window(
        &self,
        policy: PlatformOperationsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, WindowUnavailable> {
        self.window("operations", policy.key(), at).await
    }
}

#[test]
fn all_seven_reads_start_at_one_instant_before_any_owner_finishes() {
    let probe = Probe::default();
    let clocks = Cell::new(0);
    let mut result = pin!(read(&probe, &probe, &probe, || {
        clocks.set(clocks.get() + 1);
        AT.into()
    }));
    let mut cx = Context::from_waker(Waker::noop());
    assert!(result.as_mut().poll(&mut cx).is_pending());
    assert_eq!(clocks.get(), 1);
    let mut calls = probe.calls.lock().unwrap().clone();
    calls.sort_unstable();
    assert_eq!(
        calls,
        [
            ("commercial", "commercial-terms.checkout-processing-fee"),
            (
                "commercial",
                "commercial-terms.marketplace-sales-fee-schedule"
            ),
            ("operations", "platform-operations.rate-limits"),
            ("operations", "platform-operations.support-deadlines"),
            ("settlement", "settlement.clearance-window"),
            ("settlement", "settlement.payout-bounds"),
            ("settlement", "settlement.payout-fee"),
        ]
    );
    probe.ready.store(true, SeqCst);
    assert_eq!(
        result.as_mut().poll(&mut cx),
        Poll::Ready(Err(PublicPolicyReadError::Projection(
            ProjectionError::InvalidValue
        )))
    );
    assert_eq!(probe.calls.lock().unwrap().len(), 7);
    assert_eq!(clocks.get(), 1);
}

#[test]
fn refuses_an_owner_result_resolved_at_a_different_instant() {
    let probe = Probe::default();
    probe.ready.store(true, SeqCst);
    probe.stale.store(true, SeqCst);
    let future = read(&probe, &probe, &probe, || AT.into());
    fn requires_send<T: Send>(_: &T) {}
    requires_send(&future);
    assert_eq!(
        pin!(future).poll(&mut Context::from_waker(Waker::noop())),
        Poll::Ready(Err(PublicPolicyReadError::WrongResolvedInstant {
            policy_key: "settlement.payout-fee",
        }))
    );
}
