//! In-process composition of the mounted route and the actual Platform keeper.
//! Only the Catalog read and Platform control sessions are synthetic.

use super::*;
use chase_sets_platform_runtime::durable_job_waiter::{
    DurableJobListener, DurableJobNotification, DurableJobNotificationSession,
};
use chase_sets_realtime_lease::{
    realtime_stream_lease::{
        Command, CounterRow, LeaseSession, Limits, Reply,
        lifecycle::{Admission, BodyGrant, ControlPool, End, LeaseRequest, RenewalTimer, Report},
    },
    stream_tasks::StreamTasks,
};
use std::{
    num::NonZeroU32,
    sync::atomic::{AtomicUsize, Ordering},
    time::Instant,
};
use tokio::{
    sync::{Notify, mpsc},
    time::{advance, timeout},
};

const LIMIT: Duration = Duration::from_secs(2);
const LEASE_ID: &str = "catalog-fixture-lease";
const KEY: &str = "account:account:user:user";
const CATALOG_CHANNEL: &str = "catalog_source_observation_durable_job_events";
const COUNTERS: [&str; 2] = ["global", "connection:account:account:user:user"];
const TTL: NonZeroU32 = NonZeroU32::new(30_000).unwrap();

#[derive(Default)]
struct CommitGate {
    started: Notify,
    finish: Notify,
}

#[derive(Default)]
struct Control {
    commit: Option<CommitGate>,
    trace: Mutex<Vec<Command<'static>>>,
    checked_out: AtomicUsize,
    returned: AtomicUsize,
}

struct Pool(Arc<Control>);

struct ControlSession {
    control: Arc<Control>,
    in_transaction: bool,
}

impl Drop for ControlSession {
    fn drop(&mut self) {
        if !self.in_transaction {
            self.control.returned.fetch_add(1, Ordering::SeqCst);
        }
    }
}

impl ControlPool for Pool {
    type Session = ControlSession;

    async fn checkout(&mut self) -> Result<ControlSession, &'static str> {
        assert_eq!(
            self.0.checked_out.fetch_add(1, Ordering::SeqCst),
            self.0.returned.load(Ordering::SeqCst),
            "keeper must return a drained control session before taking another"
        );
        Ok(ControlSession {
            control: self.0.clone(),
            in_transaction: false,
        })
    }
}

impl LeaseSession for ControlSession {
    type Error = &'static str;

    fn drained(&self) -> bool {
        !self.in_transaction
    }

    async fn execute(&mut self, command: Command<'_>) -> Result<Reply, Self::Error> {
        let expected = [
            Command::Begin,
            Command::LockCounters,
            Command::CleanupExpired,
            Command::CountLeases(COUNTERS),
            Command::InsertLease {
                lease_id: LEASE_ID,
                connection_key: KEY,
                ttl_ms: TTL,
            },
            Command::StoreCounters(COUNTERS),
            Command::Commit,
            Command::Release(LEASE_ID),
            Command::Begin,
            Command::LockCounters,
            Command::StoreCounters(COUNTERS),
            Command::Commit,
        ];
        {
            let mut trace = self.control.trace.lock().unwrap();
            let next = expected
                .into_iter()
                .nth(trace.len())
                .expect("extra command");
            assert_eq!(next, command);
            trace.push(next);
        }
        match command {
            Command::Begin => {
                assert!(!self.in_transaction);
                self.in_transaction = true;
            }
            Command::CountLeases(_) => {
                assert!(self.in_transaction);
                return Ok(Reply::Counters(
                    COUNTERS
                        .map(|key| CounterRow {
                            counter_key: key.into(),
                            active_count: 0,
                        })
                        .into(),
                ));
            }
            Command::Commit => {
                assert!(self.in_transaction);
                // The gate holds the admission, not the release's stored counters.
                let admission = self.control.trace.lock().unwrap().len() == 7;
                if let Some(gate) = &self.control.commit
                    && admission
                {
                    gate.started.notify_one();
                    gate.finish.notified().await;
                }
                self.in_transaction = false;
            }
            Command::Release(_) => {
                assert!(!self.in_transaction);
                return Ok(Reply::Affected(1));
            }
            _ => assert!(self.in_transaction),
        }
        Ok(Reply::Done)
    }
}

struct Clock;

impl RenewalTimer for Clock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    async fn sleep_until(&mut self, at: Instant) {
        tokio::time::sleep_until(at.into()).await;
    }
}

struct PlatformGrant(BodyGrant);

impl ReplayLease for PlatformGrant {
    fn is_live(&self) -> bool {
        self.0.is_live(Clock.now())
    }

    fn poll_revoked(&self, cx: &mut Context<'_>) -> Poll<()> {
        self.0.poll_revoked(cx, Clock.now())
    }
}

#[derive(Clone)]
struct PlatformHost {
    catalog: Host,
    tasks: StreamTasks,
    control: Arc<Control>,
    report: Arc<Mutex<Option<End<&'static str>>>>,
}

impl IntegrationReplayHost for PlatformHost {
    type Session<'a> = Session;
    type Lease = PlatformGrant;

    fn spawn_replay(
        &self,
        task: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), ReplayUnavailable> {
        self.tasks.spawn_replay(task).map_err(|_| ReplayUnavailable)
    }

    fn session(&self, cancelled: ReplayCancellation) -> Session {
        self.catalog.session(cancelled)
    }

    async fn acquire(
        &self,
        connection_key: &str,
    ) -> Result<Option<PlatformGrant>, ReplayUnavailable> {
        let reports = self.report.clone();
        let (admission, _) = self
            .tasks
            .admit_lease(
                Pool(self.control.clone()),
                LeaseRequest {
                    lease_id: LEASE_ID.into(),
                    connection_key: connection_key.into(),
                    limits: Limits {
                        global: NonZeroU32::new(8).unwrap(),
                        per_connection: NonZeroU32::new(2).unwrap(),
                        ttl_ms: TTL,
                    },
                    renew_ms: NonZeroU32::new(10_000).unwrap(),
                },
                Clock,
                |error| panic!("unexpected synthetic renewal error: {error}"),
                move |report| {
                    let mut slot = reports.lock().unwrap();
                    assert!(slot.is_none());
                    // Only completed releases are acceptable to this fixture.
                    match report {
                        Report::Released {
                            end,
                            release: Ok(()),
                        } => {
                            let end = match end {
                                End::BodyClosed => End::BodyClosed,
                                End::Shutdown => End::Shutdown,
                                other => panic!("unexpected keeper end: {other:?}"),
                            };
                            *slot = Some(end);
                        }
                        other => panic!("unexpected keeper result: {other:?}"),
                    }
                },
            )
            .await
            .map_err(|_| ReplayUnavailable)?;
        match admission {
            Admission::Granted(body) => Ok(Some(PlatformGrant(body))),
            Admission::Limited => Ok(None),
            Admission::Unavailable => Err(ReplayUnavailable),
        }
    }
}

impl PlatformHost {
    fn new(scenario: Scenario, commit: Option<CommitGate>) -> Self {
        Self {
            catalog: Host {
                scenario,
                ..Host::default()
            },
            tasks: StreamTasks::default(),
            control: Arc::new(Control {
                commit,
                ..Control::default()
            }),
            report: Arc::default(),
        }
    }

    async fn get(&self) -> Response {
        mounted_request(
            integration_job_events_app(
                self.clone(),
                IntegrationJobReads::from_installed_extensions(false),
            )
            .router(),
            "GET",
            "job%2F%25+/events",
            actor(&["catalog.view"], "user"),
        )
        .await
    }

    fn assert_released(&self, expected: End<&'static str>) {
        assert_eq!(*self.report.lock().unwrap(), Some(expected),);
        // The lease is deleted first, then the counters are stored.
        assert_eq!(
            self.control.trace.lock().unwrap()[7..],
            [
                Command::Release(LEASE_ID),
                Command::Begin,
                Command::LockCounters,
                Command::StoreCounters(COUNTERS),
                Command::Commit,
            ]
        );
        assert_eq!(self.control.checked_out.load(Ordering::SeqCst), 2);
        assert_eq!(self.control.returned.load(Ordering::SeqCst), 2);
    }
}

#[tokio::test]
async fn shutdown_does_not_detach_a_platform_keeper_with_commit_in_flight() {
    let host = PlatformHost::new(Scenario::Idle, Some(CommitGate::default()));
    let gate = host.control.commit.as_ref().unwrap();
    let request_host = host.clone();
    let request = tokio::spawn(async move { request_host.get().await });
    timeout(LIMIT, gate.started.notified()).await.unwrap();
    host.tasks.close();

    let response = timeout(LIMIT, request).await.unwrap().unwrap();
    assert_eq!(response.status(), 503);
    assert_eq!(
        serde_json::from_str::<Value>(&body(response).await).unwrap()["error"]["code"],
        "durable_job_stream_limiter_unavailable",
    );
    assert_eq!(host.catalog.trace(), [Call::Open, Call::Job(ID.into())]);
    assert_eq!(
        host.control.trace.lock().unwrap().last(),
        Some(&Command::Commit)
    );
    assert_eq!(host.control.returned.load(Ordering::SeqCst), 0);
    assert!(host.report.lock().unwrap().is_none());

    let drain = host.tasks.drain();
    tokio::pin!(drain);
    tokio::select! {
        biased;
        () = &mut drain => panic!("drain skipped the keeper's pending commit"),
        () = std::future::ready(()) => {}
    }
    gate.finish.notify_one();
    timeout(LIMIT, drain).await.unwrap();
    host.assert_released(End::BodyClosed);
}

#[tokio::test]
async fn platform_shutdown_revokes_the_actual_grant_and_suppresses_queued_sse_bytes() {
    let host = PlatformHost::new(Scenario::OneRunningEvent, None);
    let response = host.get().await;
    assert_eq!(response.status(), 200);
    wait_for(&host.catalog, Call::Waiting).await;
    assert!(host.catalog.trace().contains(&Call::History(ID.into(), 8)));

    timeout(LIMIT, host.tasks.drain()).await.unwrap();
    assert!(host.catalog.trace().contains(&Call::WaitDropped));
    host.assert_released(End::Shutdown);

    let first = timeout(LIMIT, response.into_body().frame()).await.unwrap();
    assert!(
        matches!(first, Some(Err(_))),
        "body yielded a frame after revocation"
    );
}

struct ListenerInbox {
    queue: mpsc::UnboundedReceiver<DurableJobNotification>,
    processed: mpsc::UnboundedSender<()>,
    received: bool,
}

impl DurableJobNotificationSession for ListenerInbox {
    type Error = &'static str;

    fn channel(&self) -> &str {
        CATALOG_CHANNEL
    }

    async fn receive(&mut self) -> Result<Option<DurableJobNotification>, Self::Error> {
        if self.received {
            // The real driver calls receive again only after dispatching the prior notice.
            self.processed.send(()).unwrap();
        }
        let next = self.queue.recv().await;
        self.received = next.is_some();
        Ok(next)
    }

    async fn close(self) -> Result<(), Self::Error> {
        Ok(())
    }
}

fn wake_host() -> (PlatformHost, WakeFixture, DurableJobListener) {
    let (waiter, listener) = IntegrationJobWake::new();
    assert_eq!(listener.channel(), CATALOG_CHANNEL);
    let fixture = WakeFixture {
        waiter,
        visible: Arc::default(),
    };
    let mut host = PlatformHost::new(Scenario::Idle, None);
    host.catalog.wake = Some(fixture.clone());
    (host, fixture, listener)
}

fn history_reads(host: &PlatformHost) -> usize {
    host.catalog
        .trace()
        .iter()
        .filter(|call| **call == Call::History(ID.into(), 7))
        .count()
}

fn assert_current_frame(wire: &str) {
    assert!(wire.starts_with("id: 8\nevent: job.status\n"));
    assert!(wire.contains(r#""status":"completed""#));
    assert!(!wire.contains("900"));
}

#[tokio::test(start_paused = true)]
async fn only_a_matching_catalog_wake_rereads_the_mounted_history() {
    let (host, wake, listener) = wake_host();
    let (send, queue) = mpsc::unbounded_channel();
    let (processed, mut acks) = mpsc::unbounded_channel();
    let listener_task = tokio::spawn(listener.run(ListenerInbox {
        queue,
        processed,
        received: false,
    }));
    let started = tokio::time::Instant::now();
    let response = host.get().await;
    assert_eq!(response.status(), 200);
    wait_for(&host.catalog, Call::Waiting).await;
    assert_eq!(history_reads(&host), 1);
    wake.visible.store(true, Ordering::SeqCst);
    for (channel, job_id) in [("durable_job_events", ID), (CATALOG_CHANNEL, "wrong-job")] {
        send.send(DurableJobNotification {
            channel: channel.into(),
            payload: Some(json!({"jobId": job_id}).to_string()),
        })
        .unwrap();
        assert_eq!(timeout(LIMIT, acks.recv()).await.unwrap(), Some(()));
        tokio::task::yield_now().await;
        assert_eq!(history_reads(&host), 1);
    }
    send.send(DurableJobNotification {
        channel: CATALOG_CHANNEL.into(),
        payload: Some(
            json!({
                "schemaVersion": 1,
                "payloadVersion": 1,
                "kind": "durable-job.event",
                "source": "durable-job-store",
                "emittedAt": TIME,
                "payload": {"jobId": ID, "sequence": 900},
            })
            .to_string(),
        ),
    })
    .unwrap();
    assert_eq!(timeout(LIMIT, acks.recv()).await.unwrap(), Some(()));
    assert_current_frame(&body(response).await);
    assert_eq!(
        started.elapsed(),
        Duration::ZERO,
        "only the notification can have woken this read"
    );
    assert_eq!(history_reads(&host), 2);

    wake.waiter.stop();
    timeout(LIMIT, listener_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    timeout(LIMIT, host.tasks.drain()).await.unwrap();
    host.assert_released(End::BodyClosed);
}

#[tokio::test(start_paused = true)]
async fn listener_eof_keeps_the_mounted_history_poll_fallback() {
    let (host, wake, listener) = wake_host();
    let (send, queue) = mpsc::unbounded_channel();
    let (processed, _acks) = mpsc::unbounded_channel();
    let listener_task = tokio::spawn(listener.run(ListenerInbox {
        queue,
        processed,
        received: false,
    }));
    let response = host.get().await;
    assert_eq!(response.status(), 200);
    wait_for(&host.catalog, Call::Waiting).await;
    wake.visible.store(true, Ordering::SeqCst);
    drop(send);
    timeout(LIMIT, listener_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let started = tokio::time::Instant::now();
    advance(Duration::from_millis(499)).await;
    tokio::task::yield_now().await;
    assert_eq!(history_reads(&host), 1);
    advance(Duration::from_millis(1)).await;
    assert_current_frame(&body(response).await);
    assert_eq!(started.elapsed(), Duration::from_millis(500));
    assert_eq!(history_reads(&host), 2);

    wake.waiter.stop();
    timeout(LIMIT, host.tasks.drain()).await.unwrap();
    host.assert_released(End::BodyClosed);
}
