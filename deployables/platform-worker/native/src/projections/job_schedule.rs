//! The jobs' schedule: with it the host runs its scheduled jobs and lanes by itself,
//! instead of being asked for each. It is a further line of the schedule's socket:
//! `jobs.run`, then a JSON line for each job and one that starts them. They are looked at
//! until the worker sends another line or hangs up, and what they do is told as JSON lines.
//!
//! A job is still asked for on its own socket, which claims its row, takes its turn among
//! the groups' or an admission beside them, and does the work. Here is only what the worker
//! did around that: which jobs are due, whether one that is due every second has anything to
//! do, the lease that keeps two workers from asking at once, and the job's line on the
//! status page.
use crate::reach::Refused;
use crate::schedule::{ask, line, one_ends, tell};
use crate::wait_stop;
use chase_sets_platform_runtime::{
    DEFAULT_RUNNER_STATUS_HEARTBEAT_MS, HeldWorkerLease, LeasedRunnerStatus, RunnerStatusBindings,
    RunnerStatusError, RunnerStatusPublication, WorkerLeaseRequest, WorkerLeaseSession,
    WorkerLeaseStop, WorkerLeaseStore, WorkerLeaseWork, WorkerRunnerStatus,
    run_worker_lease_session,
};
use chase_sets_projection_schedule::{Cause, Failure, postgres::Databases};
use serde_json::{Map, Value, json};
use std::{
    cell::{Cell, RefCell},
    future::{Future, pending},
    path::Path,
    pin::{Pin, pin},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncWrite, AsyncWriteExt},
    sync::{
        Notify,
        mpsc::{UnboundedSender, unbounded_channel},
        watch,
    },
    time::{Instant, sleep, timeout},
};

const NAMING_LIMIT: Duration = Duration::from_secs(10);
/// A worker that takes no line for this long is gone.
const TELL_LIMIT: Duration = Duration::from_secs(30);
/// How often it is told that the jobs are looked at, when nothing else is.
const LOOKED_INTERVAL: Duration = Duration::from_secs(30);
const HEARTBEAT: Duration = Duration::from_millis(DEFAULT_RUNNER_STATUS_HEARTBEAT_MS);
/// A job that failed is left alone for five looks, then twice as long each time.
const FIRST_BACKOFF: u32 = 5;
const LONGEST_BACKOFF: Duration = Duration::from_secs(30);
const UNANSWERED: &str = "Projection host unavailable or invalid reply.";

/// What a job that is due every second waits for, and in which context: what the worker asks
/// with, written to a file by `deployables/platform-worker/__tests__/native-jobs.test.ts`.
#[derive(Clone, Copy)]
struct Question {
    context: &'static str,
    sql: &'static str,
}

fn question(job: &str) -> Option<Question> {
    static ASKED: LazyLock<Value> = LazyLock::new(|| {
        serde_json::from_str(include_str!("job_questions.json")).expect("the questions")
    });
    let asked = ASKED.get(job)?;
    let text = |name| asked[name].as_str().expect("a question's text");
    Some(Question {
        context: text("context"),
        sql: text("sql"),
    })
}

/// A hosted job and the socket that runs it.
pub struct ScheduledJob<'a> {
    name: &'static str,
    path: &'a Path,
    verb: &'static str,
    attested: Arc<str>,
    /// The lease by which one worker at a time asks for it. The job has another of its own.
    lease: String,
    uses: Vec<&'static str>,
    question: Option<Question>,
    /// What the question compares the rows with.
    compared: Option<String>,
    /// A long one, which is looked at again as soon as it has done something: a pass is one
    /// slice of what waits.
    goes_on: bool,
    /// Its turn must not begin any more, though it was asked for.
    called_off: Cell<bool>,
}

impl<'a> ScheduledJob<'a> {
    pub fn new(
        name: &'static str,
        path: &'a Path,
        verb: &'static str,
        attested: Arc<str>,
        uses: Vec<&'static str>,
        compared: Option<String>,
        goes_on: bool,
    ) -> Self {
        Self {
            name,
            path,
            verb,
            attested,
            lease: format!("native-job:{name}"),
            uses,
            question: question(name),
            compared,
            goes_on,
            called_off: Cell::new(false),
        }
    }
}

/// What the schedule reads, writes and asks.
trait World {
    type Leases: WorkerLeaseStore<Error = Failure>;
    fn leases(&self) -> &Self::Leases;
    async fn due(&self, owner: &str, jobs: &[(&str, &str)]) -> Result<Vec<usize>, Failure>;
    async fn finds(&self, question: Question, compared: Option<&str>) -> Result<bool, Failure>;
    async fn record(
        &self,
        sql: &'static str,
        status: RunnerStatusBindings<'_>,
    ) -> Result<u64, Failure>;
    async fn ask(&self, job: &ScheduledJob<'_>) -> Result<String, Cause>;
}

impl<'a> World for Databases<'a> {
    type Leases = chase_sets_projection_schedule::postgres::Control<'a>;

    fn leases(&self) -> &Self::Leases {
        self.control
    }

    async fn due(&self, owner: &str, jobs: &[(&str, &str)]) -> Result<Vec<usize>, Failure> {
        self.control.due(owner, jobs).await
    }

    async fn finds(&self, question: Question, compared: Option<&str>) -> Result<bool, Failure> {
        Databases::finds(self, question.context, question.sql, compared).await
    }

    async fn record(
        &self,
        sql: &'static str,
        status: RunnerStatusBindings<'_>,
    ) -> Result<u64, Failure> {
        self.control.record_status(sql, status).await
    }

    async fn ask(&self, job: &ScheduledJob<'_>) -> Result<String, Cause> {
        ask(job.path, job.verb, &job.attested).await
    }
}

/// How often to look, and how long a lease lasts without a renewal.
#[derive(Clone, Copy)]
struct Pace {
    poll: Duration,
    ttl_ms: u64,
    renew_ms: u64,
}

/// The hosted jobs.
pub struct JobSchedule<'a> {
    jobs: Vec<ScheduledJob<'a>>,
    running: Cell<bool>,
}

impl<'a> JobSchedule<'a> {
    pub fn new(jobs: Vec<ScheduledJob<'a>>) -> Self {
        Self {
            jobs,
            running: Cell::new(false),
        }
    }

    /// Whether the host runs them by itself now. Else the worker asks for each, and has admitted
    /// one that runs beside the groups.
    pub fn runs(&self) -> bool {
        self.running.get()
    }

    pub fn names(&self) -> impl Iterator<Item = &'static str> {
        self.jobs.iter().map(|job| job.name)
    }

    /// Whether the turn a job has been given must be left unused: the schedule that asked
    /// for it ended while it waited.
    pub fn called_off(&self, name: &str) -> bool {
        let job = self.jobs.iter().find(|job| job.name == name);
        job.is_some_and(|job| job.called_off.get())
    }

    /// One schedule, from the lines that name its jobs to the end of the last one under way.
    pub async fn answer(
        &self,
        databases: &Databases<'_>,
        refused: watch::Receiver<Refused>,
        mut read: impl AsyncBufRead + Unpin,
        write: &mut (impl AsyncWrite + Unpin),
        stopping: watch::Receiver<bool>,
    ) {
        if self.running.replace(true) {
            tell(write, "busy\n").await;
            return;
        }
        let named = timeout(NAMING_LIMIT, self.named(&mut read)).await;
        match named {
            Ok(Ok((jobs, pace))) => {
                if tell(write, "started\n").await {
                    self.run(databases, refused, &jobs, pace, read, write, stopping)
                        .await;
                }
            }
            Ok(Err(Some(job))) => {
                tell(write, &format!("refused {job}\n")).await;
            }
            _ => {
                tell(write, "refused\n").await;
            }
        }
        self.running.set(false);
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "the two ends of one connection, and what the schedule runs on"
    )]
    async fn run(
        &self,
        databases: &Databases<'_>,
        refused: watch::Receiver<Refused>,
        jobs: &[usize],
        pace: Pace,
        mut read: impl AsyncBufRead + Unpin,
        write: &mut (impl AsyncWrite + Unpin),
        stopping: watch::Receiver<bool>,
    ) {
        let (told, mut lines) = unbounded_channel();
        let jobs = jobs.iter().map(|i| &self.jobs[*i]);
        let schedule = Schedule::new(databases, databases.owner, jobs, pace, refused, told);
        let gone = Notify::new();
        let stop = async {
            tokio::select! {
                _ = line(&mut read) => {}
                () = wait_stop(stopping) => {}
                () = gone.notified() => {}
            }
        };
        let running = async {
            schedule.run(stop).await;
            // Ends the lines, once those are read.
            drop(schedule);
        };
        let telling = async {
            let mut listening = true;
            while let Some(line) = lines.recv().await {
                if listening {
                    let sent = timeout(TELL_LIMIT, write.write_all(line.as_bytes())).await;
                    listening = matches!(sent, Ok(Ok(())));
                    if !listening {
                        gone.notify_one();
                    }
                }
            }
        };
        tokio::join!(running, telling);
    }

    /// The jobs the worker names, each once. Else the one that is not, when that is wrong.
    async fn named(
        &self,
        read: &mut (impl AsyncBufRead + Unpin),
    ) -> Result<(Vec<usize>, Pace), Option<String>> {
        let mut jobs = Vec::new();
        loop {
            let line = line(read).await.ok_or(None)?;
            let line: Value = serde_json::from_str(&line).map_err(|_| None)?;
            if let Some(start) = line.get("start") {
                return Ok((jobs, pace(start).ok_or(None)?));
            }
            let name = line.get("job").and_then(Value::as_str).ok_or(None)?;
            let job = self.jobs.iter().position(|job| job.name == name);
            let Some(job) = job.filter(|job| !jobs.contains(job)) else {
                let plain = |b: u8| b.is_ascii_alphanumeric() || b"-._:".contains(&b);
                return Err(Some(name.to_owned()).filter(|name| name.bytes().all(plain)));
            };
            jobs.push(job);
        }
    }
}

fn pace(start: &Value) -> Option<Pace> {
    let ms = |name| start.get(name)?.as_u64().filter(|ms| *ms > 0);
    let pace = Pace {
        poll: Duration::from_millis(ms("pollMs")?),
        ttl_ms: ms("leaseTtlMs")?,
        renew_ms: ms("leaseRenewMs")?,
    };
    (pace.renew_ms < pace.ttl_ms).then_some(pace)
}

/// One job while a schedule runs.
struct Turn<'r> {
    job: &'r ScheduledJob<'r>,
    /// Asked for, or about to be.
    active: Cell<bool>,
    failures: Cell<u32>,
    eligible: Cell<Instant>,
    /// Out while a line of it is written.
    status: RefCell<Option<WorkerRunnerStatus<'r>>>,
    published: Cell<Option<Instant>>,
}

struct Schedule<'r, W> {
    world: &'r W,
    owner: &'r str,
    turns: Vec<Turn<'r>>,
    pace: Pace,
    refused: watch::Receiver<Refused>,
    told: UnboundedSender<String>,
    stopped: Cell<bool>,
    /// A job has done something and may have more to do.
    soon: Notify,
    began: Instant,
}

type Running<'a> = Pin<Box<dyn Future<Output = ()> + 'a>>;

impl<'r, W: World> Schedule<'r, W> {
    fn new(
        world: &'r W,
        owner: &'r str,
        jobs: impl Iterator<Item = &'r ScheduledJob<'r>>,
        pace: Pace,
        refused: watch::Receiver<Refused>,
        told: UnboundedSender<String>,
    ) -> Self {
        let began = Instant::now();
        let turns = jobs.map(|job| Turn {
            job,
            active: Cell::new(false),
            failures: Cell::new(0),
            eligible: Cell::new(began),
            status: RefCell::new(Some(WorkerRunnerStatus::new(
                job.name,
                "job",
                &job.lease,
                DEFAULT_RUNNER_STATUS_HEARTBEAT_MS,
            ))),
            published: Cell::new(None),
        });
        Self {
            world,
            owner,
            turns: turns.collect(),
            pace,
            refused,
            told,
            stopped: Cell::new(false),
            soon: Notify::new(),
            began,
        }
    }

    fn say(&self, line: &Value) {
        // Nobody listens any more once the worker has hung up.
        let _ = self.told.send(format!("{line}\n"));
    }

    /// All that are due wait for their turn together, the one that has been due longest
    /// first. After `stop` none begins, and those under way end.
    async fn run(&self, stop: impl Future<Output = ()>) {
        let mut stop = pin!(stop);
        let mut running: Vec<Running<'_>> = Vec::new();
        let mut look = Box::pin(self.look(Duration::ZERO));
        let mut unread = 0;
        let mut looked = self.began;
        loop {
            tokio::select! {
                biased;
                () = &mut stop => break,
                () = one_ends(&mut running), if !running.is_empty() => {}
                due = &mut look => {
                    if due.is_ok() == (unread > 0) {
                        self.say(&json!({ "event": "due", "read": due.is_ok() }));
                    }
                    let pause = match due {
                        Ok(due) => {
                            unread = 0;
                            for turn in due.into_iter().filter_map(|i| self.turns.get(i)) {
                                let rests = Instant::now() < turn.eligible.get();
                                if !rests && !turn.active.replace(true) {
                                    running.push(Box::pin(self.turn(turn)));
                                }
                            }
                            self.pace.poll
                        }
                        Err(_) => {
                            unread += 1;
                            backoff(self.pace.poll, unread)
                        }
                    };
                    if looked.elapsed() >= LOOKED_INTERVAL {
                        looked = Instant::now();
                        self.say(&json!({ "event": "looked" }));
                    }
                    look.set(self.look(pause));
                }
            }
        }
        // A read that is cut off here must not keep the connection from the leases' renewals.
        drop(look);
        self.stopped.set(true);
        for turn in self.turns.iter().filter(|turn| turn.active.get()) {
            turn.job.called_off.set(true);
        }
        while !running.is_empty() {
            one_ends(&mut running).await;
        }
    }

    async fn look(&self, after: Duration) -> Result<Vec<usize>, Failure> {
        // One notice that comes while this is read is kept for the next look.
        let _ = timeout(after, self.soon.notified()).await;
        let named = |turn: &Turn<'r>| (turn.job.name, turn.job.lease.as_str());
        let jobs: Vec<_> = self.turns.iter().map(named).collect();
        self.world.due(self.owner, &jobs).await
    }

    async fn turn(&self, turn: &Turn<'r>) {
        let done = self.attempt(turn).await;
        let failures = done.map_or(turn.failures.get() + 1, |_| 0);
        turn.failures.set(failures);
        if failures > 0 {
            let rests = backoff(self.pace.poll * FIRST_BACKOFF, failures - 1);
            turn.eligible.set(Instant::now() + rests);
        }
        turn.job.called_off.set(false);
        turn.active.set(false);
        if turn.job.goes_on && done.is_ok_and(|processed| processed > 0) {
            self.soon.notify_one();
        }
    }

    /// How much it did, nothing where it did not run. Err when it failed, which has been told.
    async fn attempt(&self, turn: &Turn<'r>) -> Result<u64, ()> {
        let runs = self.has_work(turn.job).await;
        // One that finds nothing still says once a minute that it was looked at.
        let published = turn.published.get();
        let silent = published.is_none_or(|at| at.elapsed() >= HEARTBEAT);
        if self.stopped.get() || !runs && !silent {
            return Ok(0);
        }
        let session = run_worker_lease_session(
            self.world.leases(),
            WorkerLeaseRequest {
                lease_name: &turn.job.lease,
                owner_id: self.owner,
                ttl_ms: self.pace.ttl_ms,
                metadata: Some(Map::from_iter([("runnerKind".into(), "job".into())])),
            },
            self.pace.renew_ms,
            || self.now(),
            |ms| sleep(Duration::from_millis(ms)),
            // It is kept until the job has ended, whoever stops.
            pending(),
            async |held| WorkerLeaseWork::Drained(self.leased(turn, held, runs).await),
        )
        .await;
        match session {
            Ok(WorkerLeaseSession::Held { stop, work, .. }) => {
                use WorkerLeaseStop::{Expired, RenewalError, RenewalLost};
                if matches!(stop, Expired | RenewalLost | RenewalError(_)) {
                    self.say(&json!({ "event": "lost", "job": turn.job.name }));
                }
                work.unwrap_or(Ok(0))
            }
            // Another worker has it.
            Ok(_) => Ok(0),
            Err(_) => {
                self.failed(turn, None, UNANSWERED);
                Err(())
            }
        }
    }

    /// Whether to ask for the job. One that waits for rows is asked for when they cannot be
    /// read: the question only saves idle passes. A job whose database refuses the host
    /// would not run.
    async fn has_work(&self, job: &ScheduledJob<'_>) -> bool {
        let refuses = |(context, _): &(&'static str, Cause)| job.uses.contains(context);
        if self.refused.borrow().iter().any(refuses) {
            return false;
        }
        match job.question {
            None => true,
            Some(question) => {
                let found = self.world.finds(question, job.compared.as_deref());
                found.await.unwrap_or(true)
            }
        }
    }

    async fn leased(&self, turn: &Turn<'r>, held: &HeldWorkerLease, runs: bool) -> Result<u64, ()> {
        use LeasedRunnerStatus::{Completed, Failed, Starting};
        let token = Some(held.receipt().fencing_token);
        let unwritten = |()| self.failed(turn, token, "The job's status could not be written.");
        if !runs {
            let idle = self.publish(turn, held, Completed { processed: 0 });
            return idle.await.map(|()| 0).map_err(unwritten);
        }
        self.publish(turn, held, Starting)
            .await
            .map_err(unwritten)?;
        if self.stopped.get() || !held.is_active(self.now()) {
            return Ok(0);
        }
        let name = turn.job.name;
        self.say(&json!({ "event": "began", "job": name }));
        let began = Instant::now();
        let reply = self.world.ask(turn.job).await;
        let reply = reply.as_deref().map(str::trim_end);
        let processed = reply.ok().and_then(processed);
        let failure = match (reply, processed) {
            (Ok("failed"), _) => Some(format!("Native job failed: {name}.")),
            (_, None) => Some(UNANSWERED.to_owned()),
            _ => None,
        };
        if failure.is_none() {
            let ms = u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
            self.say(&json!({
                "event": "ended", "job": name, "token": token.map(|token| token.to_string()),
                "reply": reply.unwrap_or_default(), "runMs": ms,
            }));
        }
        // A job cut off by the end of the schedule, or run without the lease, has not failed.
        if self.stopped.get() || !held.is_active(self.now()) {
            return Ok(0);
        }
        let Some(message) = failure else {
            let processed = processed.unwrap_or(0);
            let done = self.publish(turn, held, Completed { processed });
            return done.await.map(|()| processed).map_err(unwritten);
        };
        // That it failed is told in any case.
        let _ = self.publish(turn, held, Failed { message: &message }).await;
        self.failed(turn, token, &message);
        Err(())
    }

    /// Ok as well when the lease was lost, under which nothing is written any more.
    async fn publish(
        &self,
        turn: &Turn<'r>,
        held: &HeldWorkerLease,
        status: LeasedRunnerStatus<'_>,
    ) -> Result<(), ()> {
        let Some(mut known) = turn.status.take() else {
            return Ok(());
        };
        let done = known
            .publish(
                held,
                || self.now(),
                status,
                async |sql, row| self.world.record(sql, row).await,
            )
            .await;
        turn.status.replace(Some(known));
        match done {
            Ok(RunnerStatusPublication::Unchanged) | Err(RunnerStatusError::InactiveLease) => {
                Ok(())
            }
            Ok(_) => {
                turn.published.set(Some(Instant::now()));
                Ok(())
            }
            Err(_) => Err(()),
        }
    }

    /// `message` is one of a few fixed texts.
    fn failed(&self, turn: &Turn<'r>, token: Option<i64>, message: &str) {
        self.say(&json!({
            "event": "failed", "job": turn.job.name,
            "token": token.map(|token| token.to_string()), "message": message,
        }));
    }

    fn now(&self) -> u64 {
        u64::try_from(self.began.elapsed().as_millis()).unwrap_or(u64::MAX)
    }
}

/// Twice as long each time, up to a limit that a longer first wait exceeds.
fn backoff(first: Duration, times: u32) -> Duration {
    (first * 2_u32.pow(times.min(10))).min(LONGEST_BACKOFF.max(first))
}

/// How many items a pass worked through, by its reply. None for one that did not end well.
fn processed(reply: &str) -> Option<u64> {
    if matches!(reply, "not-due" | "contended") {
        return Some(0);
    }
    let counts = reply.strip_prefix("ran ")?;
    counts.split(' ').nth(1)?.parse().ok()
}

#[cfg(test)]
#[path = "job_schedule_tests.rs"]
mod tests;
