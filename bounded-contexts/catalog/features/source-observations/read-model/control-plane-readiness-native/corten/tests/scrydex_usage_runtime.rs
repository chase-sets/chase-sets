use std::{
    future::{Future, poll_fn},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::Poll,
    time::Duration,
};

use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation, scrydex_usage_cache::RefreshPurpose,
};
use catalog_integration_job_corten::scrydex_usage::{
    RefreshRefused, RetentionRefused, ScrydexUsageOwner, ScrydexUsageRuntime, UsageResponse,
    UsageUnavailable,
};
use serde_json::{Value, json};
use tokio::{
    sync::{Notify, mpsc},
    time::timeout,
};

const NOW: &str = "2026-10-09T12:00:00.000Z";
const FRESH_EDGE: &str = "2026-10-09T12:15:00.000Z";
const LIMIT: Duration = Duration::from_secs(2);
type Task = Pin<Box<dyn Future<Output = ()> + Send>>;

struct Grant(&'static str);

struct Control {
    calls: Mutex<Vec<(&'static str, RefreshPurpose)>>,
    now: Mutex<&'static str>,
    entered: Notify,
    complete: Notify,
    reject_launch: AtomicBool,
    refuse_refresh: AtomicBool,
    refuse_retention: AtomicBool,
    retained: Mutex<Vec<Value>>,
}

struct Owner {
    tasks: mpsc::UnboundedSender<Task>,
    control: Arc<Control>,
}

impl ScrydexUsageOwner for Owner {
    type Admission = Grant;

    fn now_iso(&self) -> String {
        (*self.control.now.lock().unwrap()).into()
    }

    fn supervise(
        &self,
        task: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), RefreshRefused> {
        if self.control.reject_launch.load(Ordering::SeqCst) {
            return Err(RefreshRefused);
        }
        self.tasks.send(Box::pin(task)).map_err(|_| RefreshRefused)
    }

    async fn refresh(
        &self,
        admission: Grant,
        purpose: RefreshPurpose,
    ) -> Result<UsageResponse, RefreshRefused> {
        self.control
            .calls
            .lock()
            .unwrap()
            .push((admission.0, purpose));
        self.control.entered.notify_one();
        self.control.complete.notified().await;
        if self.control.refuse_refresh.load(Ordering::SeqCst) {
            return Err(RefreshRefused);
        }
        Ok(UsageResponse::Success {
            checked_at_ms: 1_791_547_200_000,
            body: json!({"data": {
                "period_start": "2026-09-30T20:00:00-04:00",
                "period_end": "2026-11-01T00:00:00Z",
                "total_credits_consumed": 10,
                "overage_credits_consumed": 0,
                "credits_remaining": 90,
                "account_id": "fixture-owner-private-only",
                "daily_usage": [{ "credits_consumed": 7 }]
            }}),
        })
    }

    async fn retain(&self, snapshot: &ProviderUsageObservation) -> Result<(), RetentionRefused> {
        if self.control.refuse_retention.load(Ordering::SeqCst) {
            return Err(RetentionRefused);
        }
        self.control
            .retained
            .lock()
            .unwrap()
            .push(serde_json::to_value(snapshot).unwrap());
        Ok(())
    }
}

fn fixture() -> (
    ScrydexUsageRuntime<Owner>,
    mpsc::UnboundedReceiver<Task>,
    Arc<Control>,
) {
    let (send, receive) = mpsc::unbounded_channel();
    let control = Arc::new(Control {
        calls: Mutex::default(),
        now: Mutex::new(NOW),
        entered: Notify::new(),
        complete: Notify::new(),
        reject_launch: AtomicBool::new(false),
        refuse_refresh: AtomicBool::new(false),
        refuse_retention: AtomicBool::new(false),
        retained: Mutex::default(),
    });
    (
        ScrydexUsageRuntime::new(Owner {
            tasks: send,
            control: control.clone(),
        }),
        receive,
        control,
    )
}

async fn require_wait<F: Future>(mut read: Pin<&mut F>) {
    poll_fn(|cx| {
        assert!(
            read.as_mut().poll(cx).is_pending(),
            "read returned before the owner completed"
        );
        Poll::Ready(())
    })
    .await;
}

#[tokio::test]
async fn initiating_request_can_disconnect_without_using_joiner_authority_or_losing_evidence() {
    let (usage, mut tasks, control) = fixture();
    assert!(matches!(
        usage.diagnostics(),
        Err(UsageUnavailable::DiagnosticWouldRefresh)
    ));
    assert!(tasks.try_recv().is_err());
    let mut first = Box::pin(usage.read(Grant("first"), RefreshPurpose::Readiness));
    require_wait(first.as_mut()).await;
    let accepted = tokio::spawn(tasks.try_recv().unwrap());
    timeout(LIMIT, control.entered.notified()).await.unwrap();

    let mut join = Box::pin(usage.read(Grant("joiner"), RefreshPurpose::Bootstrap));
    require_wait(join.as_mut()).await;
    drop(first);
    assert!(
        tasks.try_recv().is_err(),
        "joiner scheduled another refresh"
    );
    assert!(matches!(
        usage.diagnostics(),
        Err(UsageUnavailable::DiagnosticWouldRefresh)
    ));
    assert_eq!(
        *control.calls.lock().unwrap(),
        [("first", RefreshPurpose::Readiness)]
    );

    control.complete.notify_one();
    let receipt = timeout(LIMIT, join).await.unwrap().unwrap();
    timeout(LIMIT, accepted).await.unwrap().unwrap();
    assert_eq!(receipt.attempted_at.as_deref(), Some(NOW));
    assert_eq!(receipt.remaining_credits, Some(90.0));
    assert_eq!(usage.diagnostics().unwrap().remaining_credits, Some(90.0));
    assert_eq!(
        usage
            .read(Grant("unused"), RefreshPurpose::Bootstrap)
            .await
            .unwrap()
            .remaining_credits,
        Some(90.0)
    );
    assert!(tasks.try_recv().is_err());
    assert_eq!(control.calls.lock().unwrap().len(), 1);
    let retained = control.retained.lock().unwrap();
    assert_eq!(
        retained.len(),
        2,
        "joined and cached ordinary reads retain; disconnected and diagnostics do not"
    );
    assert_eq!(retained[0], retained[1]);
    assert_eq!(
        retained[0]["billingPeriod"],
        json!({
            "startsAt": "2026-10-01T00:00:00.000Z",
            "endsAt": "2026-11-01T00:00:00.000Z",
            "overageCreditsConsumed": 0.0,
        })
    );
    let wire = retained[0].to_string();
    assert!(!wire.contains("fixture-owner-private-only") && !wire.contains("daily_usage"));
}

#[tokio::test]
async fn supervisor_rejection_and_unpolled_cancellation_wake_waiters_without_recording_an_attempt()
{
    let (usage, mut tasks, control) = fixture();
    control.reject_launch.store(true, Ordering::SeqCst);
    assert!(matches!(
        usage
            .read(Grant("rejected"), RefreshPurpose::Readiness)
            .await,
        Err(UsageUnavailable::OwnerUnavailable)
    ));
    assert!(tasks.try_recv().is_err());
    control.reject_launch.store(false, Ordering::SeqCst);

    let mut first = Box::pin(usage.read(Grant("not-polled"), RefreshPurpose::Readiness));
    require_wait(first.as_mut()).await;
    let mut join = Box::pin(usage.read(Grant("joiner"), RefreshPurpose::Bootstrap));
    require_wait(join.as_mut()).await;
    drop(tasks.try_recv().unwrap());
    assert!(matches!(
        timeout(LIMIT, first).await.unwrap(),
        Err(UsageUnavailable::OwnerUnavailable)
    ));
    assert!(matches!(
        timeout(LIMIT, join).await.unwrap(),
        Err(UsageUnavailable::OwnerUnavailable)
    ));
    assert!(matches!(
        usage.diagnostics(),
        Err(UsageUnavailable::DiagnosticWouldRefresh)
    ));
    assert!(control.calls.lock().unwrap().is_empty());

    let mut next = Box::pin(usage.read(Grant("next"), RefreshPurpose::Bootstrap));
    require_wait(next.as_mut()).await;
    control.complete.notify_one();
    timeout(LIMIT, tasks.try_recv().unwrap()).await.unwrap();
    assert!(timeout(LIMIT, next).await.unwrap().is_ok());
    assert_eq!(
        *control.calls.lock().unwrap(),
        [("next", RefreshPurpose::Bootstrap)]
    );
}

#[tokio::test]
async fn owner_admission_refusal_is_not_a_completed_provider_failure() {
    let (usage, mut tasks, control) = fixture();
    let mut initial = Box::pin(usage.read(Grant("initial"), RefreshPurpose::Bootstrap));
    require_wait(initial.as_mut()).await;
    control.complete.notify_one();
    timeout(LIMIT, tasks.try_recv().unwrap()).await.unwrap();
    assert_eq!(
        timeout(LIMIT, initial)
            .await
            .unwrap()
            .unwrap()
            .observed_at
            .as_deref(),
        Some(NOW)
    );

    *control.now.lock().unwrap() = FRESH_EDGE;
    control.refuse_refresh.store(true, Ordering::SeqCst);
    let mut refused = Box::pin(usage.read(Grant("denied"), RefreshPurpose::Bootstrap));
    require_wait(refused.as_mut()).await;
    control.complete.notify_one();
    timeout(LIMIT, tasks.try_recv().unwrap()).await.unwrap();
    assert!(matches!(
        timeout(LIMIT, refused).await.unwrap(),
        Err(UsageUnavailable::OwnerUnavailable)
    ));
    assert!(matches!(
        usage.diagnostics(),
        Err(UsageUnavailable::DiagnosticWouldRefresh)
    ));
    // Read at the previous clock instant to prove that the original evidence
    // and timestamp survived, rather than being overwritten or cleared.
    *control.now.lock().unwrap() = NOW;
    let retained = usage.diagnostics().unwrap();
    assert_eq!(retained.observed_at.as_deref(), Some(NOW));
    assert_eq!(retained.attempted_at.as_deref(), Some(NOW));
    assert_eq!(retained.remaining_credits, Some(90.0));
    assert_eq!(control.retained.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn retention_failure_refuses_the_read_but_does_not_repeat_the_provider_operation() {
    let (usage, mut tasks, control) = fixture();
    control.refuse_retention.store(true, Ordering::SeqCst);
    let mut first = Box::pin(usage.read(Grant("first"), RefreshPurpose::Bootstrap));
    require_wait(first.as_mut()).await;
    control.complete.notify_one();
    timeout(LIMIT, tasks.try_recv().unwrap()).await.unwrap();
    assert!(matches!(
        timeout(LIMIT, first).await.unwrap(),
        Err(UsageUnavailable::RetentionUnavailable)
    ));
    assert!(control.retained.lock().unwrap().is_empty());
    control.refuse_retention.store(false, Ordering::SeqCst);
    assert_eq!(
        timeout(LIMIT, usage.read(Grant("warm"), RefreshPurpose::Bootstrap))
            .await
            .unwrap()
            .unwrap()
            .remaining_credits,
        Some(90.0)
    );
    assert_eq!(
        usage.read_unconfigured().await.unwrap().attempt_state,
        "not-configured"
    );
    assert!(tasks.try_recv().is_err());
    assert_eq!(
        *control.calls.lock().unwrap(),
        [("first", RefreshPurpose::Bootstrap)]
    );
    let retained = control.retained.lock().unwrap();
    assert_eq!(retained.len(), 2);
    assert_eq!(retained[1]["attemptState"], "not-configured");
    assert!(retained[1]["remainingCredits"].is_null());
}
