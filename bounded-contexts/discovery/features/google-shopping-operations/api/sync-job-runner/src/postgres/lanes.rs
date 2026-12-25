//! The lanes that tell Google of the feed and ask what it made of it. Each works through
//! the jobs of one kind, which operators and the scheduled jobs queue.
//!
//! A live question may be asked again after a crash or a lost claim. It says how an offer
//! now is, so Google is left as it would be had it been asked once.
use super::{Endpoint, Error, JobPass, SUBMITTED, enqueue, feed, schedule};
use crate::{
    CHANGES_QUEUED, DIAGNOSTICS, FULL, INCREMENTAL, batch, changes, incremental,
    progress::{Check, Checks, Outcome, PROCESSED, Progress},
    rows::{self, Record, Row, Step},
};
use chase_sets_google_merchant::{Answer, Ask, Client, DRY_RUN_ONLY, Merchant, Mode, kept};
use chase_sets_platform_runtime::{DurableJobProgressCheckpoint, DurableJobProgressOptions};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    lane::{Claim, Ended, Halt, Held, Jobs, Lane, Record as Job, run_lane_fenced},
    row::iso_millis,
    steps::{Completion, Fault, Steps},
    sweeps::{Done, Failed},
};
use serde_json::Value;
use std::{
    num::NonZeroU32,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// The most rows read at a time. A pass gets through fewer live questions.
const PAGE: i64 = 50;
/// How long a pass works.
const WORKING: Duration = Duration::from_secs(4);
/// How far into its pass a lane may still ask Google. After a later question the pass could
/// be over before the answer is written down.
pub(crate) const ASKING: Duration = Duration::from_secs(6);
/// How long the incremental lane rests once the database did not take the job for its due
/// changes, or it would ask again every second.
const RESTING: Duration = Duration::from_secs(30);

/// What the messages of each lane's jobs call its work.
pub(crate) const FULL_SYNC: &str = "full sync";
pub(crate) const INCREMENTAL_SYNC: &str = "incremental sync";
pub(crate) const DIAGNOSTICS_REFRESH: &str = "diagnostics refresh";

/// One leased pass over the full syncs operators ask for.
pub async fn run_full_sync(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let lane = FullSync(Pass::begin()?);
    run_lane_fenced(&lane, interval_ms, target, control, owner).await
}

/// One leased pass over the syncs of listings that changed or are due again.
pub async fn run_incremental_sync(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let lane = IncrementalSync(Pass::begin()?);
    run_lane_fenced(&lane, interval_ms, target, control, owner).await
}

/// One leased pass over the refreshes of what Google made of the feed.
pub async fn run_diagnostics_refresh(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let lane = DiagnosticsRefresh(Pass::begin()?);
    run_lane_fenced(&lane, interval_ms, target, control, owner).await
}

/// What a pass goes by.
struct Pass {
    merchant: &'static Merchant,
    /// Before it opened a session, so that this counts as well.
    started: Instant,
}

impl Pass {
    fn begin() -> Result<Self, Error> {
        Ok(Self {
            merchant: kept().ok_or(Error::Session)?,
            started: Instant::now(),
        })
    }
}

const fn lane(name: &'static str) -> Schedule {
    Schedule {
        // After `ASKING` and the longest question a pass has time for the statements left.
        statement_seconds: NonZeroU32::new(2).unwrap(),
        pass_timeout: Duration::from_secs(70),
        ..schedule(name)
    }
}

const fn jobs(kind: &'static [&'static str]) -> Jobs {
    let events = "discovery_google_shopping_sync_job_events";
    Jobs {
        channel: events,
        ..Jobs::new("discovery_google_shopping_sync_jobs", events, kind)
    }
}

/// Public so the host's registry reads its schedule.
pub struct FullSync(Pass);
impl Lane for FullSync {
    const SCHEDULE: Schedule = lane("job:discovery.google-shopping-full-sync-jobs.lane-1");
    const JOBS: Jobs = jobs(&[FULL]);
    const SLICE: Duration = WORKING;
    const FAILED: &'static str = "Google Shopping full sync job failed.";
    const TERMINALS: Option<&'static str> = None;

    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let mut run = Run::begin(claim, &self.0, FULL_SYNC, Some(feed::ALL)).await?;
        loop {
            let (last, page) = (run.progress.current.clone(), run.page);
            let rows = async |held: &Handler<'_>| feed::after(held, last.as_deref(), page).await;
            let rows = read(claim, rows).await?;
            if rows.is_empty() {
                return run.complete(claim).await;
            }
            for row in &rows {
                run.sync(claim, row, &[]).await?;
            }
        }
    }

    fn failed(&self, job: &Job, message: &str) -> Value {
        failed(job, message)
    }
}

/// Public so the host's registry reads its schedule.
pub struct IncrementalSync(Pass);
impl Lane for IncrementalSync {
    const SCHEDULE: Schedule = lane("job:discovery.google-shopping-incremental-sync-jobs.lane-1");
    const JOBS: Jobs = jobs(&[INCREMENTAL]);
    const SLICE: Duration = WORKING;
    const FAILED: &'static str = "Google Shopping incremental sync job failed.";
    const TERMINALS: Option<&'static str> = None;

    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let mut run = Run::begin(claim, &self.0, INCREMENTAL_SYNC, None).await?;
        let payload = claim.job().payload.clone();
        let listings = texts(&payload["listingIds"]).ok_or(Error::State)?;
        let rows = async |held: &Handler<'_>| feed::listed(held, &listings).await;
        let rows = read(claim, rows).await?;
        for row in rows::left(&listings, rows, run.progress.current.as_deref()) {
            let reasons = texts(&payload["reasonsByListingId"][&row.listing]);
            run.sync(claim, &row, &reasons.unwrap_or_default()).await?;
        }
        run.complete(claim).await
    }

    fn failed(&self, job: &Job, message: &str) -> Value {
        failed(job, message)
    }

    /// Queues the changes that are due when no other sync waits. They are taken in the
    /// transaction that stores their job, so without one they wait on.
    async fn before(&self, steps: &mut Steps<'_>) -> Result<Done, Error> {
        let queue = async |handler: &mut Handler<'_>| {
            if feed::waits(handler, INCREMENTAL, Self::SCHEDULE.name).await? {
                return Ok(());
            }
            feed::patient(handler).await?;
            let due = feed::drain(handler).await?;
            let requests = due
                .iter()
                .map(|(listing, reasons)| (listing.as_str(), changes(reasons)));
            match incremental(self.0.merchant.mode(), requests, CHANGES_QUEUED) {
                Some(job) => enqueue(handler, &job).await.map(drop),
                None => Ok(()),
            }
        };
        let Err(error) = steps.on(Self::SCHEDULE.target, queue).await else {
            return Ok(JobPass::NotDue.into());
        };
        let code = match Fault::from(error) {
            Fault::Failed(code) => code,
            Fault::Ends(error) => return Err(error),
        };
        steps.complete_as(Completion::AgainAfter(RESTING));
        let nothing = JobPass::Ran {
            due: 0,
            ran: 0,
            acted: 0,
        };
        Ok(Done {
            failed: vec![Failed {
                item: INCREMENTAL.into(),
                code: Some(code),
            }],
            ..nothing.into()
        })
    }
}

/// Public so the host's registry reads its schedule.
pub struct DiagnosticsRefresh(Pass);
impl Lane for DiagnosticsRefresh {
    const SCHEDULE: Schedule = lane("job:discovery.google-shopping-diagnostics-jobs.lane-1");
    const JOBS: Jobs = jobs(&[DIAGNOSTICS]);
    const SLICE: Duration = WORKING;
    const FAILED: &'static str = "Google Shopping diagnostics refresh job failed.";
    const TERMINALS: Option<&'static str> = None;

    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let mut run = Run::begin(claim, &self.0, DIAGNOSTICS_REFRESH, Some(SUBMITTED)).await?;
        let saved = claim.job().result.as_ref();
        let saved = saved.and_then(|result| result.get("diagnostics"));
        run.checks = Some(saved.map_or_else(|| Checks::of(run.progress.total), Checks::read));
        loop {
            let (last, page) = (run.progress.current.clone(), run.page);
            let rows =
                async |held: &Handler<'_>| feed::sent_after(held, last.as_deref(), page).await;
            let rows = read(claim, rows).await?;
            if rows.is_empty() {
                return run.complete(claim).await;
            }
            for (row, issues) in &rows {
                run.look(claim, row, issues).await?;
            }
        }
    }

    fn failed(&self, job: &Job, message: &str) -> Value {
        failed(job, message)
    }
}

/// Reads the feed for a job, which may take longer than a write.
async fn read<T>(
    claim: &mut Claim<'_, '_>,
    rows: impl AsyncFn(&Handler<'_>) -> Result<T, Error>,
) -> Result<T, Halt> {
    claim
        .on(async |held: &mut Held<'_, '_>| {
            feed::patient(held).await?;
            Ok(rows(held).await?)
        })
        .await
}

fn failed(job: &Job, message: &str) -> Value {
    Progress::read(&job.progress).json("failed", message)
}

/// The texts of an array.
fn texts(list: &Value) -> Option<Vec<&str>> {
    Some(list.as_array()?.iter().filter_map(Value::as_str).collect())
}

/// Now, in the whole milliseconds of a JavaScript date.
fn now() -> SystemTime {
    UNIX_EPOCH + Duration::from_millis(millis())
}

fn millis() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.unwrap_or_default().as_millis() as u64
}

/// What became of a row: how its job counts it and what is written to it.
struct Settled {
    outcome: Outcome,
    check: Option<Check>,
    record: Option<Record>,
}

impl From<Outcome> for Settled {
    fn from(outcome: Outcome) -> Self {
        (outcome, None).into()
    }
}

impl From<(Outcome, Option<Record>)> for Settled {
    fn from((outcome, record): (Outcome, Option<Record>)) -> Self {
        Self {
            outcome,
            check: None,
            record,
        }
    }
}

impl From<(Check, Option<Record>)> for Settled {
    fn from((check, record): (Check, Option<Record>)) -> Self {
        Self {
            outcome: check.outcome(),
            check: Some(check),
            record,
        }
    }
}

/// Whether PostgreSQL will never take what was to be written to a row (`Writes::record`).
/// What it will not take of the job fails the job, and what stops the lane itself, a lost
/// lease or connection or a statement out of time, still does.
fn refused(kept: Result<(), Halt>) -> Result<bool, Halt> {
    match kept {
        Err(Halt::Error(Error::State)) => Ok(true),
        kept => kept.map(|()| false),
    }
}

/// How far a lane is with the job it claimed.
struct Run {
    /// What the job's messages call it.
    what: &'static str,
    mode: Mode,
    client: Client<'static>,
    /// When its pass began.
    started: Instant,
    /// None for a dry run, which writes to no row.
    writes: Option<feed::Writes>,
    page: i64,
    progress: Progress,
    /// What a refresh adds to the job's result.
    checks: Option<Checks>,
    checkpoint: DurableJobProgressCheckpoint,
}

impl Run {
    /// Goes on with a job from what was last saved of it, or starts it. `count` is for one
    /// whose rows may be others by now than it was queued for.
    async fn begin(
        claim: &mut Claim<'_, '_>,
        pass: &Pass,
        what: &'static str,
        count: Option<&'static str>,
    ) -> Result<Self, Halt> {
        let job = claim.job();
        let mode = job.payload["mode"].as_str().and_then(Mode::named);
        let mode = mode.ok_or(Error::State)?;
        let batch = batch(job.payload["batchSize"].as_f64().unwrap_or(f64::NAN));
        let mut progress = Progress::read(&job.progress);
        if job.progress["phase"] != "processing" {
            progress = claim
                .on(async |held: &mut Held<'_, '_>| {
                    let mut progress = progress.clone();
                    if let Some(count) = count {
                        feed::patient(held).await?;
                        progress.total = feed::count(held, count).await?;
                    }
                    let message = format!("Processing Google Shopping {what}.");
                    let started = progress.json("processing", &message);
                    held.save(&started, None).await?;
                    Ok(progress)
                })
                .await?;
        }
        // Only now: the incumbent, too, says that a job began before it refuses it.
        let client = pass.merchant.client(mode);
        let client = client.ok_or_else(|| Halt::Fail(DRY_RUN_ONLY.into()))?;
        let writes = if mode == Mode::Live {
            let writes = async |held: &mut Held<'_, '_>| Ok(feed::Writes::prepare(held).await?);
            Some(claim.on(writes).await?)
        } else {
            None
        };
        Ok(Self {
            what,
            mode,
            client,
            started: pass.started,
            writes,
            page: batch.min(PAGE),
            progress,
            checks: None,
            checkpoint: DurableJobProgressCheckpoint::new(DurableJobProgressOptions {
                min_completed_delta: (batch / 2) as f64,
                ..Default::default()
            }),
        })
    }

    /// Does with a row what it needs (`processGoogleShoppingSyncRow`).
    async fn sync(
        &mut self,
        claim: &mut Claim<'_, '_>,
        row: &Row,
        reasons: &[&str],
    ) -> Result<(), Halt> {
        let at = now();
        let ask = match row.step(reasons) {
            Step::Leave(outcome) => return self.keep(claim, row, at, outcome.into()).await,
            Step::Empty => {
                let empty = (Outcome::Failed, Some(rows::empty()));
                return self.keep(claim, row, at, empty.into()).await;
            }
            Step::Ask(ask) => ask,
        };
        let answer = self.ask(claim, ask).await?;
        let kept = self.keep(claim, row, at, rows::synced(ask, answer).into());
        if refused(kept.await)? {
            let failed = rows::synced(ask, Answer::Exception(rows::UNSYNCED.into()));
            self.keep(claim, row, at, failed.into()).await?;
        }
        Ok(())
    }

    /// Asks what Google made of a row (`processGoogleShoppingDiagnosticsRow`).
    async fn look(
        &mut self,
        claim: &mut Claim<'_, '_>,
        row: &Row,
        issues: &Value,
    ) -> Result<(), Halt> {
        let at = now();
        let seen = iso_millis(at.into()).ok_or(Error::State)?;
        let ask = Ask::Status(&row.offer);
        let answer = self.ask(claim, ask).await?;
        let found = rows::checked(ask, answer, issues, &seen);
        if refused(self.keep(claim, row, at, found.into()).await)? {
            let failed = Answer::Exception(rows::UNCHECKED.into());
            let failed = rows::checked(ask, failed, issues, &seen);
            self.keep(claim, row, at, failed.into()).await?;
        }
        Ok(())
    }

    /// Asks Google, with no transaction open and the claim held for longer than it can take.
    /// Late in a pass it stops instead, with what it did saved.
    async fn ask(&self, claim: &mut Claim<'_, '_>, ask: Ask<'_>) -> Result<Answer, Halt> {
        if self.mode == Mode::Live {
            claim.renew().await?;
            if self.started.elapsed() > ASKING {
                if Progress::read(&claim.job().progress) != self.progress {
                    let (progress, result) = self.so_far();
                    claim
                        .on(async |held: &mut Held<'_, '_>| {
                            held.save(&progress, Some(&result)).await
                        })
                        .await?;
                }
                return Err(Halt::Pause);
            }
        }
        Ok(self.client.ask(ask).await)
    }

    /// Counts a row, writes what became of it and saves the job when that is due or the
    /// pass is over. A row PostgreSQL will never take so is not counted.
    async fn keep(
        &mut self,
        claim: &mut Claim<'_, '_>,
        row: &Row,
        at: SystemTime,
        done: Settled,
    ) -> Result<(), Halt> {
        let before = (self.progress.clone(), self.checks.clone());
        self.progress.add(&row.id, done.outcome);
        if let (Some(checks), Some(check)) = (&mut self.checks, done.check) {
            checks.add(check);
        }
        let record = self.writes.as_ref().zip(done.record.as_ref());
        let over = claim.check();
        let completed = Some(self.progress.completed as f64);
        let save = over.is_err() || self.checkpoint.due(completed, millis() as f64);
        let (progress, result) = self.so_far();
        let write = async |held: &mut Held<'_, '_>| -> Result<(), Halt> {
            if let Some((writes, record)) = record {
                writes.record(held, row, at, record).await?;
            }
            if save {
                held.save(&progress, Some(&result)).await?;
            }
            Ok(())
        };
        let written = if record.is_some() {
            claim.settle(write).await
        } else if save {
            claim.on(write).await
        } else {
            Ok(())
        };
        if written.is_err() {
            (self.progress, self.checks) = before;
        }
        written?;
        if save {
            self.checkpoint.record(completed, millis() as f64);
        }
        over
    }

    /// The job's progress and result while it has more rows to do.
    fn so_far(&self) -> (Value, Value) {
        (self.progress.json("processing", PROCESSED), self.result())
    }

    fn result(&self) -> Value {
        let mut result = self.progress.result(self.mode);
        if let Some(checks) = &self.checks {
            result["diagnostics"] = checks.json(self.mode);
        }
        result
    }

    async fn complete(mut self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        self.progress.total = self.progress.total.max(self.progress.completed);
        let message = format!("Google Shopping {} completed.", self.what);
        let progress = self.progress.json("completed", &message);
        let result = self.result();
        claim
            .on(async |held: &mut Held<'_, '_>| held.complete(&progress, &result).await)
            .await
    }
}
