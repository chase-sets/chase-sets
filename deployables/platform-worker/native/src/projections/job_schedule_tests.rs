use super::*;
use chase_sets_platform_runtime::WorkerLeaseRow;
use std::collections::HashSet;
use tokio::sync::mpsc::UnboundedReceiver;

const HOURLY: &str = "support.fixture-sweep";
const ASKS: &str = "marketplace.managed-offer-work";

/// A job's name, its state, how much it did and its error.
type Status = (String, &'static str, i32, Option<String>);

/// The control plane, the contexts and the jobs' sockets, in memory.
#[derive(Default)]
struct Fake {
    due: RefCell<Vec<&'static str>>,
    unreadable: Cell<bool>,
    reads: Cell<u32>,
    finds: Cell<Option<bool>>,
    compared: RefCell<Vec<Option<String>>>,
    /// Leases another worker has.
    elsewhere: RefCell<HashSet<String>>,
    held: RefCell<Vec<String>>,
    /// No renewal of a lease is accepted any more.
    loses: Cell<bool>,
    statuses: RefCell<Vec<Status>>,
    asked: RefCell<Vec<&'static str>>,
    reply: RefCell<Option<Result<&'static str, Cause>>>,
    /// The control plane's one connection, and how long a look at what is due has it.
    connection: tokio::sync::Mutex<()>,
    looks: Cell<Duration>,
    /// How long a job takes, its wait for a turn with it.
    takes: Cell<Duration>,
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

    async fn renew(&self, _: &str, _: [&str; 2], fence: i64, _: &str) -> Result<u64, Failure> {
        assert_eq!(fence, 7);
        let _connection = self.connection.lock().await;
        Ok(u64::from(!self.loses.get()))
    }

    async fn release(&self, _: &str, [name, _]: [&str; 2], _: i64) -> Result<(), Failure> {
        let _connection = self.connection.lock().await;
        self.held.borrow_mut().retain(|held| held != name);
        Ok(())
    }
}

impl World for Fake {
    type Leases = Self;

    fn leases(&self) -> &Self {
        self
    }

    async fn due(&self, _: &str, jobs: &[(&str, &str)]) -> Result<Vec<usize>, Failure> {
        self.reads.set(self.reads.get() + 1);
        let _connection = self.connection.lock().await;
        sleep(self.looks.get()).await;
        if self.unreadable.get() {
            return Err(Cause::Connect.into());
        }
        let due = self.due.borrow();
        let place = |due: &&str| jobs.iter().position(|(name, _)| name == due);
        Ok(due.iter().filter_map(place).collect())
    }

    async fn finds(
        &self,
        question: &'static Question,
        compared: Option<&str>,
    ) -> Result<bool, Failure> {
        assert_eq!(question.context, "marketplace");
        self.compared.borrow_mut().push(compared.map(Into::into));
        self.finds.get().ok_or_else(|| Cause::Connect.into())
    }

    async fn record(&self, _: &str, row: RunnerStatusBindings<'_>) -> Result<u64, Failure> {
        assert_eq!((row.runner_kind, row.fencing_token), ("job", 7));
        self.statuses.borrow_mut().push((
            row.runner_name.into(),
            row.state,
            row.last_processed,
            row.last_error.map(Into::into),
        ));
        Ok(1)
    }

    async fn ask(&self, job: &ScheduledJob<'_>) -> Result<String, Cause> {
        assert!(
            self.held
                .borrow()
                .contains(&format!("native-job:{}", job.name))
        );
        self.asked.borrow_mut().push(job.name);
        sleep(self.takes.get()).await;
        if job.called_off.get() {
            return Ok("contended\n".into());
        }
        self.reply
            .borrow()
            .unwrap_or(Ok("ran 3 2 1\n"))
            .map(Into::into)
    }
}

fn job(name: &'static str) -> ScheduledJob<'static> {
    let uses = vec!["marketplace"];
    ScheduledJob::new(
        name,
        Path::new("fixture"),
        "fixture.run",
        Arc::from("fixture\n"),
        uses,
        None,
        false,
    )
}

/// One that runs beside the groups, a slice at a time.
fn long(compared: &str) -> ScheduledJob<'static> {
    ScheduledJob {
        compared: Some(compared.into()),
        goes_on: true,
        ..job(ASKS)
    }
}

/// Runs a schedule of both jobs for as long as `script` does, and gives what it told.
async fn during(fake: &Fake, script: impl AsyncFnOnce()) -> Vec<Value> {
    refusing(fake, &watch::Sender::default(), script).await
}

async fn refusing(
    fake: &Fake,
    refused: &watch::Sender<Refused>,
    script: impl AsyncFnOnce(),
) -> Vec<Value> {
    scheduling(fake, &[job(HOURLY), job(ASKS)], refused, script).await
}

async fn scheduling(
    fake: &Fake,
    jobs: &[ScheduledJob<'static>],
    refused: &watch::Sender<Refused>,
    script: impl AsyncFnOnce(),
) -> Vec<Value> {
    let pace = Pace {
        poll: Duration::from_secs(1),
        ttl_ms: 30_000,
        renew_ms: 10_000,
    };
    let (told, lines) = unbounded_channel();
    let schedule = Schedule::new(
        fake,
        "worker-1",
        jobs.iter(),
        pace,
        refused.subscribe(),
        told,
    );
    schedule.run(script()).await;
    assert!(fake.held.borrow().is_empty(), "a lease was kept");
    assert!(jobs.iter().all(|job| !job.called_off.get()));
    drop(schedule);
    read(lines)
}

fn read(mut lines: UnboundedReceiver<String>) -> Vec<Value> {
    std::iter::from_fn(|| lines.try_recv().ok())
        .map(|line| serde_json::from_str(&line).unwrap())
        .collect()
}

fn told(lines: &[Value], event: &str) -> usize {
    lines.iter().filter(|line| line["event"] == event).count()
}

async fn seconds(n: f32) {
    sleep(Duration::from_secs_f32(n)).await;
}

#[test]
fn a_job_that_waits_for_rows_has_its_question() {
    let asked = question(ASKS).unwrap();
    assert_eq!(asked.context, "marketplace");
    assert!(asked.sql.starts_with("SELECT 1 FROM "), "{}", asked.sql);
    assert!(question(HOURLY).is_none());
}

#[test]
fn a_start_names_its_times() {
    let start = json!({ "pollMs": 1000, "leaseTtlMs": 30000, "leaseRenewMs": 10000 });
    assert!(pace(&start).is_some());
    for (name, wrong) in [("pollMs", 0), ("leaseTtlMs", 10_000), ("leaseRenewMs", 0)] {
        let mut start = start.clone();
        start[name] = wrong.into();
        assert!(pace(&start).is_none(), "{name}");
    }
}

#[test]
fn a_reply_says_how_much_was_done() {
    for (reply, expected) in [
        ("ran 3 2 1", Some(2)),
        ("ran 3 2 1 a=23505 fixtureAmount:1.00", Some(2)),
        ("not-due", Some(0)),
        ("contended", Some(0)),
        ("failed", None),
        ("ran", None),
        ("", None),
    ] {
        assert_eq!(processed(reply), expected, "{reply}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_due_job_is_asked_for_under_its_lease_and_told() {
    let fake = Fake::default();
    fake.due.replace(vec![HOURLY]);
    fake.takes.set(Duration::from_millis(40));
    let lines = during(&fake, async || {
        seconds(0.5).await;
        fake.due.take();
        seconds(3.0).await;
    })
    .await;
    assert_eq!(*fake.asked.borrow(), [HOURLY]);
    let expected = [
        json!({ "event": "began", "job": HOURLY }),
        json!({ "event": "ended", "job": HOURLY, "token": "7", "reply": "ran 3 2 1", "runMs": 40 }),
    ];
    assert_eq!(lines, expected);
    let line = |state, processed| (HOURLY.to_owned(), state, processed, None);
    assert_eq!(
        *fake.statuses.borrow(),
        [line("running", 0), line("running", 2)]
    );
}

#[tokio::test(start_paused = true)]
async fn all_that_are_due_wait_together_in_the_order_read() {
    let fake = Fake::default();
    fake.due.replace(vec![ASKS, HOURLY]);
    fake.finds.set(Some(true));
    fake.takes.set(Duration::from_secs(20));
    during(&fake, async || seconds(5.0).await).await;
    // Neither is asked for a second time while it waits or works.
    assert_eq!(*fake.asked.borrow(), [ASKS, HOURLY]);
}

#[tokio::test(start_paused = true)]
async fn a_job_without_work_only_says_once_a_minute_that_it_was_looked_at() {
    let fake = Fake::default();
    fake.due.replace(vec![ASKS]);
    fake.finds.set(Some(false));
    let lines = during(&fake, async || seconds(130.0).await).await;
    assert!(fake.asked.borrow().is_empty());
    assert_eq!(fake.statuses.borrow().len(), 3);
    assert!(
        fake.statuses
            .borrow()
            .iter()
            .all(|row| row.1 == "caught-up")
    );
    assert_eq!(told(&lines, "looked"), lines.len());
    assert_eq!(lines.len(), 4);

    // A question that is not answered decides against nothing.
    fake.finds.set(None);
    during(&fake, async || seconds(0.5).await).await;
    assert_eq!(*fake.asked.borrow(), [ASKS]);
}

#[tokio::test(start_paused = true)]
async fn a_job_whose_database_refuses_is_not_asked_for() {
    let fake = Fake::default();
    fake.due.replace(vec![HOURLY]);
    let refused = watch::Sender::new(vec![("marketplace", Cause::Connect)]);
    refusing(&fake, &refused, async || {
        seconds(3.0).await;
        assert!(fake.asked.borrow().is_empty());
        refused.send_replace(Vec::new());
        seconds(1.5).await;
    })
    .await;
    assert!(!fake.asked.borrow().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_job_another_worker_has_is_left_for_that_look() {
    let fake = Fake::default();
    fake.due.replace(vec![HOURLY]);
    fake.elsewhere
        .borrow_mut()
        .insert(format!("native-job:{HOURLY}"));
    let lines = during(&fake, async || seconds(2.5).await).await;
    assert!(fake.asked.borrow().is_empty() && lines.is_empty());
    assert!(fake.statuses.borrow().is_empty());
    assert_eq!(fake.reads.get(), 3);
}

#[tokio::test(start_paused = true)]
async fn a_failed_job_rests_twice_as_long_each_time() {
    let fake = Fake::default();
    fake.due.replace(vec![HOURLY]);
    fake.reply.replace(Some(Ok("failed\n")));
    let lines = during(&fake, async || {
        // At 0, 5, 15, 35 and then every 30 s.
        seconds(36.5).await;
        assert_eq!(fake.asked.borrow().len(), 4);
        seconds(31.0).await;
        assert_eq!(fake.asked.borrow().len(), 5);
        fake.reply.replace(Some(Err(Cause::Host)));
        seconds(30.0).await;
        fake.reply.take();
        seconds(32.0).await;
    })
    .await;
    let failures: Vec<_> = lines
        .iter()
        .filter(|line| line["event"] == "failed")
        .collect();
    assert_eq!(failures.len(), 6);
    let message = format!("Native job failed: {HOURLY}.");
    let first = json!({ "event": "failed", "job": HOURLY, "token": "7", "message": message });
    assert_eq!(*failures[0], first);
    assert_eq!(failures[5]["message"], UNANSWERED);
    let statuses = fake.statuses.borrow();
    let error = (HOURLY.to_owned(), "error", 0, Some(message));
    assert!(statuses.contains(&error));
    // One that ended well is due again at the next look.
    assert!(told(&lines, "ended") > 1);
}

#[tokio::test(start_paused = true)]
async fn an_unreadable_control_plane_is_told_once_and_asked_less_often() {
    let fake = Fake::default();
    fake.unreadable.set(true);
    let lines = during(&fake, async || {
        // After 2, 4, 8 and 16 s, then every 30 s.
        seconds(100.0).await;
        assert_eq!(fake.reads.get(), 7);
        fake.unreadable.set(false);
        seconds(31.0).await;
    })
    .await;
    let lines: Vec<_> = lines.iter().filter(|line| line["event"] == "due").collect();
    let read = |read: bool| json!({ "event": "due", "read": read });
    assert_eq!(lines, [&read(false), &read(true)]);
}

#[tokio::test(start_paused = true)]
async fn a_job_that_waits_for_its_turn_when_the_schedule_ends_is_called_off() {
    let fake = Fake::default();
    fake.due.replace(vec![HOURLY]);
    fake.takes.set(Duration::from_secs(20));
    let began = Instant::now();
    let lines = during(&fake, async || seconds(5.0).await).await;
    // It is still waited for, with its lease, and says nothing of itself afterwards.
    assert_eq!(began.elapsed(), Duration::from_secs(20));
    assert_eq!(lines.last().unwrap()["reply"], "contended");
    assert_eq!(fake.statuses.borrow().len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_stop_during_a_look_leaves_the_connection_to_the_jobs_under_way() {
    let fake = Fake::default();
    fake.due.replace(vec![HOURLY]);
    fake.takes.set(Duration::from_secs(20));
    let stopped = during(&fake, async || {
        seconds(0.5).await;
        fake.looks.set(Duration::from_secs(3));
        seconds(1.5).await;
        assert!(fake.connection.try_lock().is_err());
    });
    // Its lease is renewed after 10 s and given back at the end.
    let ended = timeout(Duration::from_secs(60), stopped).await;
    assert!(ended.is_ok(), "the look kept the connection");
}

#[tokio::test(start_paused = true)]
async fn a_long_job_goes_on_at_once_until_nothing_is_left() {
    let fake = Fake::default();
    fake.due.replace(vec![ASKS]);
    fake.finds.set(Some(true));
    fake.takes.set(Duration::from_millis(300));
    let refused = watch::Sender::default();
    scheduling(&fake, &[long("model-1")], &refused, async || {
        // At 0, 0.3, 0.6 and 0.9 s.
        seconds(1.1).await;
        assert_eq!(fake.asked.borrow().len(), 4);
        fake.reply.replace(Some(Ok("ran 0 0 0\n")));
        // The one under way ends at 1.2 s, the next at 2.5 s.
        seconds(1.3).await;
        assert_eq!(fake.asked.borrow().len(), 5);
    })
    .await;
    let compared = fake.compared.borrow();
    assert!(
        compared
            .iter()
            .all(|with| with.as_deref() == Some("model-1"))
    );
}

#[tokio::test(start_paused = true)]
async fn a_long_job_that_fails_rests() {
    let fake = Fake::default();
    fake.due.replace(vec![ASKS]);
    fake.finds.set(Some(true));
    fake.reply.replace(Some(Ok("failed\n")));
    let refused = watch::Sender::default();
    scheduling(&fake, &[long("true")], &refused, async || {
        seconds(4.5).await
    })
    .await;
    assert_eq!(fake.asked.borrow().len(), 1);
}

#[test]
fn only_a_job_of_the_schedule_is_called_off() {
    let jobs = JobSchedule::new(vec![job(HOURLY)]);
    assert!(!jobs.called_off(HOURLY) && !jobs.called_off("other"));
    jobs.jobs[0].called_off.set(true);
    assert!(jobs.called_off(HOURLY));
    assert!(!jobs.runs());
    jobs.running.set(true);
    assert!(jobs.runs());
}

#[tokio::test(start_paused = true)]
async fn a_job_whose_lease_is_lost_ends_without_a_status() {
    let fake = Fake::default();
    fake.due.replace(vec![HOURLY]);
    fake.takes.set(Duration::from_secs(20));
    fake.loses.set(true);
    let lines = during(&fake, async || {
        seconds(5.0).await;
        fake.due.take();
        seconds(20.0).await;
    })
    .await;
    let events: Vec<_> = lines
        .iter()
        .map(|line| line["event"].as_str().unwrap())
        .collect();
    assert_eq!(events, ["began", "ended", "lost"]);
    assert_eq!(fake.statuses.borrow().len(), 1);
}
