use super::*;
use crate::realtime_stream_lease::lifecycle::{
    Admission, ControlPool, End, LeaseRequest, RenewalTimer, Report, handoff,
};
use std::{
    future::{Future, pending, poll_fn},
    pin::{Pin, pin},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::Wake,
    time::{Duration, Instant},
};

#[derive(Default)]
struct Fixture {
    checkouts: AtomicUsize,
    returned: AtomicUsize,
}

struct Pool {
    plans: VecDeque<Plan>,
    proof: Arc<Fixture>,
}

type HeldStatement = (Command<'static>, Pin<Box<dyn Future<Output = ()> + Send>>);

struct Plan {
    steps: Vec<Step>,
    hold: Option<HeldStatement>,
}

struct Pooled {
    session: Session,
    hold: Option<HeldStatement>,
    proof: Arc<Fixture>,
}

impl Drop for Pooled {
    fn drop(&mut self) {
        self.proof.returned.fetch_add(1, Ordering::SeqCst);
        if !std::thread::panicking() {
            assert!(self.session.expected.is_empty(), "missing lease statements");
            assert!(
                self.session.drained(),
                "returned a session with a pending transaction"
            );
        }
    }
}

impl LeaseSession for Pooled {
    type Error = &'static str;

    fn drained(&self) -> bool {
        self.session.drained()
    }

    async fn execute(&mut self, command: Command<'_>) -> Result<Reply, Self::Error> {
        if let Some((expected, gate)) = &mut self.hold
            && *expected == command
        {
            gate.await;
        }
        self.session.execute(command).await
    }
}

impl ControlPool for Pool {
    type Session = Pooled;

    async fn checkout(&mut self) -> Result<Pooled, &'static str> {
        // The keeper must not pin a pool connection between operations.
        assert_eq!(
            self.proof.checkouts.load(Ordering::SeqCst),
            self.proof.returned.load(Ordering::SeqCst)
        );
        let plan = self.plans.pop_front().expect("unexpected checkout");
        self.proof.checkouts.fetch_add(1, Ordering::SeqCst);
        Ok(Pooled {
            session: Session::new(plan.steps),
            hold: plan.hold,
            proof: self.proof.clone(),
        })
    }
}

struct Timer(Option<Arc<AtomicBool>>, Instant);

impl Timer {
    fn new(tick: Option<Arc<AtomicBool>>) -> Self {
        Self(tick, Instant::now())
    }
}

impl RenewalTimer for Timer {
    fn now(&self) -> Instant {
        self.1
    }

    async fn sleep_until(&mut self, at: Instant) {
        if at == self.1 + Duration::from_secs(30) {
            return pending().await;
        }
        assert_eq!(at, self.1 + Duration::from_secs(10));
        match self.0.take() {
            Some(ready) => until(&ready).await,
            None => pending().await,
        }
    }
}

async fn until(flag: &AtomicBool) {
    poll_fn(|_| {
        if flag.load(Ordering::SeqCst) {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
}

#[derive(Default)]
struct WakeCount(AtomicUsize);

impl Wake for WakeCount {
    fn wake(self: Arc<Self>) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

fn plan(steps: impl IntoIterator<Item = Step>) -> Plan {
    Plan {
        steps: steps.into_iter().collect(),
        hold: None,
    }
}

impl Plan {
    fn hold_until(&mut self, command: Command<'static>, flag: &Arc<AtomicBool>) {
        let flag = flag.clone();
        self.hold = Some((command, Box::pin(async move { until(&flag).await })));
    }
}

fn reservation() -> Plan {
    plan(
        locks(counters(4, 1))
            .into_iter()
            .chain(writes())
            .chain([(Command::Commit, Ok(Reply::Done))]),
    )
}

fn release() -> Plan {
    plan([(Command::Release(ID), Ok(Reply::Done))])
}

fn pool(plans: impl IntoIterator<Item = Plan>) -> (Pool, Arc<Fixture>) {
    let proof = Arc::new(Fixture::default());
    (
        Pool {
            plans: plans.into_iter().collect(),
            proof: proof.clone(),
        },
        proof,
    )
}

fn request() -> LeaseRequest {
    LeaseRequest {
        lease_id: ID.to_owned(),
        connection_key: KEY.to_owned(),
        limits: limits(),
        renew_ms: nz(10_000),
    }
}

fn poll<T>(future: Pin<&mut impl Future<Output = T>>) -> Poll<T> {
    future.poll(&mut Context::from_waker(Waker::noop()))
}

fn returned(proof: &Fixture, count: usize) {
    assert_eq!(proof.checkouts.load(Ordering::SeqCst), count);
    assert_eq!(proof.returned.load(Ordering::SeqCst), count);
}

fn unexpected_renewal_error(error: &&str) {
    panic!("unexpected renewal operation error: {error}");
}

struct BodySource<'a>(&'a AtomicUsize);

impl Drop for BodySource<'_> {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

#[test]
fn dropping_the_body_wakes_the_owner_and_returns_capacity_once() {
    let (pool, proof) = pool([reservation(), release()]);
    let (waiter, task) = handoff();
    let mut owner = pin!(task.run(
        pool,
        request(),
        Timer::new(None),
        pending(),
        unexpected_renewal_error
    ));
    let wakes = Arc::new(WakeCount::default());
    let waker = Waker::from(wakes.clone());
    assert!(
        owner
            .as_mut()
            .poll(&mut Context::from_waker(&waker))
            .is_pending()
    );
    let Admission::Granted(grant) = ready(waiter.wait()) else {
        panic!("the committed lease was not granted")
    };
    assert_eq!(grant.active_connection_count, 5);
    returned(&proof, 1);
    drop(grant);
    assert_eq!(wakes.0.load(Ordering::SeqCst), 1);
    assert_eq!(
        poll(owner.as_mut()),
        Poll::Ready(Report::Released {
            end: End::BodyClosed,
            release: Ok(())
        })
    );
    returned(&proof, 2);
}

#[test]
fn a_disconnect_during_commit_drains_and_releases_the_late_grant() {
    let commit = Arc::new(AtomicBool::new(false));
    let mut acquire = reservation();
    acquire.hold_until(Command::Commit, &commit);
    let (pool, proof) = pool([acquire, release()]);
    let (waiter, task) = handoff();
    let mut owner = pin!(task.run(
        pool,
        request(),
        Timer::new(None),
        pending(),
        unexpected_renewal_error
    ));
    let mut admission = Box::pin(waiter.wait());
    assert!(poll(owner.as_mut()).is_pending());
    assert!(poll(admission.as_mut()).is_pending());
    assert_eq!(proof.returned.load(Ordering::SeqCst), 0);
    drop(admission);
    commit.store(true, Ordering::SeqCst);
    assert_eq!(
        poll(owner.as_mut()),
        Poll::Ready(Report::Released {
            end: End::BodyClosed,
            release: Ok(())
        })
    );
    returned(&proof, 2);
}

#[cfg(feature = "tokio-host")]
#[tokio::test(flavor = "current_thread")]
async fn supervised_admission_survives_cancellation_after_commit_is_sent() {
    use crate::stream_tasks::StreamTasks;
    use tokio::{sync::oneshot, time::timeout};

    let deadline = Duration::from_secs(2);
    let (commit_started, started) = oneshot::channel();
    let (finish_commit, finish) = oneshot::channel();
    let mut acquire = reservation();
    acquire.hold = Some((
        Command::Commit,
        Box::pin(async {
            commit_started.send(()).unwrap();
            finish.await.unwrap();
        }),
    ));
    let (pool, proof) = pool([acquire, release()]);
    let (observed, report) = oneshot::channel();
    let tasks = StreamTasks::default();
    let mut admission = Box::pin(tasks.admit_lease(
        pool,
        request(),
        Timer::new(None),
        unexpected_renewal_error,
        |report| {
            observed
                .send(matches!(
                    report,
                    Report::Released {
                        end: End::BodyClosed,
                        release: Ok(())
                    }
                ))
                .unwrap();
        },
    ));
    tokio::select! {
        result = timeout(deadline, started) => result.unwrap().unwrap(),
        _ = &mut admission => panic!("admitted before COMMIT acknowledged"),
    }
    assert_eq!(proof.checkouts.load(Ordering::SeqCst), 1);
    assert_eq!(proof.returned.load(Ordering::SeqCst), 0);
    drop(admission);
    tasks.close();
    let drain = tasks.drain();
    tokio::pin!(drain);
    tokio::select! {
        biased;
        () = &mut drain => panic!("drained before pending COMMIT reconciled"),
        () = std::future::ready(()) => {}
    }
    finish_commit.send(()).unwrap();
    timeout(deadline, drain).await.unwrap();
    assert!(timeout(deadline, report).await.unwrap().unwrap());
    returned(&proof, 2);
}

#[test]
fn leased_body_forwards_live_frames_then_releases_at_eof_even_if_transport_retains_it() {
    let (pool, proof) = pool([reservation(), release()]);
    let (waiter, task) = handoff();
    let timer = Timer::new(None);
    let now = timer.now();
    let mut owner = pin!(task.run(pool, request(), timer, pending(), unexpected_renewal_error));
    assert!(poll(owner.as_mut()).is_pending());
    let Admission::Granted(grant) = ready(waiter.wait()) else {
        panic!("the committed lease was not granted")
    };
    let drops = AtomicUsize::new(0);
    let mut body = grant.bind(BodySource(&drops));
    let mut cx = Context::from_waker(Waker::noop());
    assert_eq!(
        body.poll_next(&mut cx, || now, |_, _| Poll::Ready(Some("frame"))),
        Poll::Ready(Some("frame"))
    );
    assert_eq!(drops.load(Ordering::SeqCst), 0);
    assert_eq!(
        body.poll_next::<&str>(&mut cx, || now, |_, _| Poll::Ready(None)),
        Poll::Ready(None)
    );
    assert_eq!(drops.load(Ordering::SeqCst), 1);
    assert_eq!(
        poll(owner.as_mut()),
        Poll::Ready(Report::Released {
            end: End::BodyClosed,
            release: Ok(())
        })
    );
    assert_eq!(
        body.poll_next::<&str>(
            &mut cx,
            || panic!("ended body needs no clock"),
            |_, _| { panic!("ended body must not poll its source") }
        ),
        Poll::Ready(None)
    );
    returned(&proof, 2);
}

#[test]
fn leased_body_withholds_a_ready_frame_if_the_poll_crossed_expiry() {
    let (pool, proof) = pool([reservation(), release()]);
    let (waiter, task) = handoff();
    let timer = Timer::new(None);
    let now = timer.now();
    let mut owner = pin!(task.run(pool, request(), timer, pending(), unexpected_renewal_error));
    assert!(poll(owner.as_mut()).is_pending());
    let Admission::Granted(grant) = ready(waiter.wait()) else {
        panic!("the committed lease was not granted")
    };
    let drops = AtomicUsize::new(0);
    let mut body = grant.bind(BodySource(&drops));
    let mut times = [now, now + Duration::from_secs(30)].into_iter();
    let mut cx = Context::from_waker(Waker::noop());
    assert_eq!(
        body.poll_next(
            &mut cx,
            || times.next().unwrap(),
            |_, _| Poll::Ready(Some("late frame"))
        ),
        Poll::Ready(None)
    );
    assert!(times.next().is_none());
    assert_eq!(drops.load(Ordering::SeqCst), 1);
    assert_eq!(
        poll(owner.as_mut()),
        Poll::Ready(Report::Released {
            end: End::Expired,
            release: Ok(())
        })
    );
    returned(&proof, 2);
}

#[test]
fn a_missing_renewal_revokes_the_body_before_async_release_finishes() {
    assert_revoked_before_release(Reply::Affected(0), End::Expired);
}

#[test]
fn a_wrong_renewal_reply_is_not_a_retryable_operation_error() {
    assert_revoked_before_release(Reply::Done, End::RenewalFailed(Failure::UnexpectedReply));
}

fn assert_revoked_before_release(reply: Reply, end: End<&'static str>) {
    let tick = Arc::new(AtomicBool::new(false));
    let finish = Arc::new(AtomicBool::new(false));
    let renew = plan([(
        Command::Renew {
            lease_id: ID,
            ttl_ms: limits().ttl_ms,
        },
        Ok(reply),
    )]);
    let mut cleanup = release();
    cleanup.hold_until(Command::Release(ID), &finish);
    let (pool, proof) = pool([reservation(), renew, cleanup]);
    let (waiter, task) = handoff();
    let timer = Timer::new(Some(tick.clone()));
    let now = timer.now();
    let mut owner = pin!(task.run(pool, request(), timer, pending(), unexpected_renewal_error));
    assert!(poll(owner.as_mut()).is_pending());
    let Admission::Granted(grant) = ready(waiter.wait()) else {
        panic!("the committed lease was not granted")
    };
    let wakes = Arc::new(WakeCount::default());
    let waker = Waker::from(wakes.clone());
    let mut cx = Context::from_waker(&waker);
    let drops = AtomicUsize::new(0);
    let mut body = grant.bind(BodySource(&drops));
    assert!(
        body.poll_next::<()>(&mut cx, || now, |_, _| Poll::Pending)
            .is_pending()
    );
    tick.store(true, Ordering::SeqCst);
    assert!(poll(owner.as_mut()).is_pending());
    assert_eq!(wakes.0.load(Ordering::SeqCst), 1);
    assert_eq!(
        body.poll_next::<()>(&mut cx, || now, |_, _| panic!("revoked source was polled")),
        Poll::Ready(None)
    );
    assert_eq!(drops.load(Ordering::SeqCst), 1);
    assert_eq!(proof.returned.load(Ordering::SeqCst), 2);
    finish.store(true, Ordering::SeqCst);
    assert_eq!(
        poll(owner.as_mut()),
        Poll::Ready(Report::Released {
            end,
            release: Ok(())
        })
    );
    returned(&proof, 3);
}

#[test]
fn a_shutdown_before_handoff_cannot_grant_a_body() {
    let stop = Arc::new(AtomicBool::new(false));
    let commit = Arc::new(AtomicBool::new(false));
    let mut acquire = reservation();
    acquire.hold_until(Command::Commit, &commit);
    let (pool, proof) = pool([acquire, release()]);
    let (waiter, task) = handoff();
    let shutdown = async { until(&stop).await };
    let mut owner = pin!(task.run(
        pool,
        request(),
        Timer::new(None),
        shutdown,
        unexpected_renewal_error
    ));
    assert!(poll(owner.as_mut()).is_pending());
    stop.store(true, Ordering::SeqCst);
    commit.store(true, Ordering::SeqCst);
    assert_eq!(
        poll(owner.as_mut()),
        Poll::Ready(Report::Released {
            end: End::Shutdown,
            release: Ok(())
        })
    );
    assert!(matches!(ready(waiter.wait()), Admission::Unavailable));
    returned(&proof, 2);
}

#[test]
fn a_limit_refusal_rolls_back_without_a_second_checkout() {
    let limited = plan(
        locks(counters(10, 1))
            .into_iter()
            .chain([(Command::Rollback, Ok(Reply::Done))]),
    );
    let (pool, proof) = pool([limited]);
    let (waiter, task) = handoff();
    assert_eq!(
        ready(task.run(
            pool,
            request(),
            Timer::new(None),
            pending(),
            unexpected_renewal_error
        )),
        Report::Limited
    );
    assert!(matches!(ready(waiter.wait()), Admission::Limited));
    returned(&proof, 1);
}

#[test]
fn a_limit_refusal_is_not_a_body_grant_or_a_release() {
    let refusal = plan(
        locks(counters(6, 2))
            .into_iter()
            .chain([(Command::Rollback, Ok(Reply::Done))]),
    );
    let (pool, proof) = pool([refusal]);
    let (waiter, task) = handoff();
    assert_eq!(
        ready(task.run(
            pool,
            request(),
            Timer::new(None),
            pending(),
            unexpected_renewal_error
        )),
        Report::Limited
    );
    assert!(matches!(ready(waiter.wait()), Admission::Limited));
    returned(&proof, 1);
}
