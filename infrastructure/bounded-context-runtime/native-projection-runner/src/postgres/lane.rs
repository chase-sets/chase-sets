//! A durable job lane: work that people and programs ask for in a context's own
//! job tables (`createDurableJobLaneRunners` over platform-runtime's
//! durable-job-store.ts and durable-job-work-units.ts).
//!
//! A pass holds the incumbent lane's lease and takes claims one after another
//! for as long as its slice lasts. A claim is worked through in transactions of
//! its own. Each of them renews the claim first, so nothing is written for one
//! that was lost, and saves how far the job has come with what it did.
//!
//! Work the slice cuts short is parked: the claim stays, on the same attempt,
//! for the lane's next pass. A worker that was told to stop gives its claims back,
//! parked ones included (`worker_stopping`), and a whole job gets its attempt back
//! with that. The claim of a worker that died expires, and what failed for a passing
//! reason waits to be tried again. Both count the attempt, and a whole job that never
//! works runs out of them.
//!
//! A unit does not, as its store sets no limit on attempts. But while it waits so does
//! the rest of its job, whose units are worked in their order, so the lane fails one
//! that shows no sign of ending: on its `UNIT_ATTEMPTS`th attempt for any error but an
//! open reservation, and once its claims were lost `LOST_CLAIMS` times in a row, as when
//! its work ends the worker each time. A TypeScript lane counts lost claims in the same
//! tokens and fails a unit after as many.
use super::{
    Endpoint, Error, Handler, Session,
    append::{Context, now},
    job::{JobPass, Schedule, Transactions},
    row::iso_millis,
    source::Audit,
    steps::{Steps, run_steps_fenced},
    sweeps::{Done, Failed},
};
use crate::js;
pub use chase_sets_platform_runtime::DurableJobStatus;
use chase_sets_platform_runtime::{
    DURABLE_JOB_EXHAUSTED_REASON, DURABLE_JOB_HANDOFF_DELAY_MS, DURABLE_JOB_STORE_SOURCE,
    DURABLE_JOB_WORK_UNITS_SOURCE, DurableJobAcquirePolicy, DurableJobLaneStatements,
    DurableJobPublicFields, DurableJobWorkUnitStatements, durable_job_event_notice,
};
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use std::{
    future::Future,
    ops::{Deref, DerefMut},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql, Type},
};

/// How long a claim outlives its last renewal. Longer than any pass, so one
/// renewal covers the rest of it, a call to another service included.
const CLAIM: Duration = Duration::from_secs(120);
const CLAIM_MS: &str = "120000";
/// How many claims of a unit may be lost in a row before the next one fails it.
const LOST_CLAIMS: u32 = 10;
/// On this attempt and any later one an error that might have passed fails a unit. With
/// the store's backoff that is after about an hour and a half. Every attempt counts,
/// whatever ended it, but a database that is down takes no claims: what still fails by
/// then is the unit's own.
const UNIT_ATTEMPTS: i32 = 100;
const NOTIFY: &str = "SELECT pg_notify($1, $2)";

static STOPPING: AtomicBool = AtomicBool::new(false);

/// Called by the host as soon as the worker asks it to stop, before its last
/// passes end: what they would park from then on they give back. That costs a whole
/// job no attempt, and a unit's stays counted. The host then runs each lane once
/// more, which gives back what an earlier pass parked. One that stops for a failure
/// of its own does neither.
pub fn worker_stopping() {
    STOPPING.store(true, Ordering::SeqCst);
}

fn stopping() -> bool {
    STOPPING.load(Ordering::SeqCst)
}

/// A workflow's tables, which kinds of its jobs the lane claims whole, and what
/// a status event tells of one.
pub struct Jobs {
    pub jobs: &'static str,
    pub events: &'static str,
    /// Where an event wakes those who wait for it.
    pub channel: &'static str,
    /// None for a lane that works only on units.
    pub kinds: &'static [&'static str],
    /// Looks for a job to claim whole before it looks for a unit, so that a long job's
    /// units do not keep the others waiting. Only for a lane that claims no kind both
    /// ways: one that cuts jobs has to end their units first.
    pub whole_first: bool,
    pub units: Option<Units>,
    /// Units of jobs of other kinds in the same table, claimed in this order once
    /// none of `units` can be, each within limits of its own.
    pub later: &'static [Units],
    /// Kinds of the jobs with units that `Lane::reconcile` may end: those that stayed
    /// open with no unit left to end them, looked for when no claim is to be had.
    pub reconciled: &'static [&'static str],
    pub snapshot: fn(&Record) -> Value,
}

impl Jobs {
    /// Without units, on the stores' default channel and with their default
    /// snapshot. Units it is given go before the jobs it claims whole.
    pub const fn new(
        jobs: &'static str,
        events: &'static str,
        kinds: &'static [&'static str],
    ) -> Self {
        Self {
            jobs,
            events,
            channel: "durable_job_events",
            kinds,
            whole_first: false,
            units: None,
            later: &[],
            reconciled: &[],
            snapshot: Record::public,
        }
    }

    fn unit_claims(&self) -> impl Iterator<Item = &Units> {
        self.units.iter().chain(self.later)
    }
}

/// The table of a workflow's work units, the kinds of the jobs whose units the
/// lane claims, and how many of them may be claimed at a time, by every lane
/// together, in the workflow and in one job.
pub struct Units {
    pub table: &'static str,
    pub kinds: &'static [&'static str],
    pub workflow_limit: i32,
    pub job_limit: i32,
}

/// `Units::workflow_limit` and `Units::job_limit`, as a worker was told them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub workflow: i32,
    pub job: i32,
}

/// A job as its row holds it, its times as `toISOString` writes them.
#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub id: String,
    pub kind: String,
    pub status: DurableJobStatus,
    pub payload: Value,
    pub progress: Value,
    pub result: Option<Value>,
    pub error_message: Option<String>,
    pub event_context: Option<Value>,
    /// How often it was claimed, this time included.
    pub attempt: i32,
    pub created_at: String,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub updated_at: String,
}

impl Record {
    /// `toDurableJobPublicSnapshot`.
    pub fn public(&self) -> Value {
        DurableJobPublicFields {
            job_id: &self.id,
            job_kind: &self.kind,
            status: self.status,
            progress: &self.progress,
            result: self.result.as_ref(),
            error_message: self.error_message.as_deref(),
            created_at: &self.created_at,
            started_at: self.started_at.as_deref(),
            completed_at: self.completed_at.as_deref(),
            updated_at: &self.updated_at,
        }
        .to_json()
    }

    /// The context it was asked in, for what its lane appends. None for a job
    /// that was stored without one.
    pub fn context(&self) -> Option<Context> {
        let text = |of: Option<&Value>, name: &str| of?.get(name)?.as_str().map(str::to_owned);
        let context = self.event_context.as_ref()?;
        let (audit, trace) = (context.get("audit"), context.get("trace"));
        Some(Context {
            audit: Audit {
                performed_by_user_id: text(audit, "performedByUserId")?,
                for_account_id: text(audit, "forAccountId")?,
                tenant_id: text(Some(context), "tenantId")?,
            },
            trace_id: text(trace, "traceId"),
            span_id: text(trace, "spanId"),
            parent_span_id: text(trace, "parentSpanId"),
            trace_state: text(trace, "traceState"),
        })
    }

    fn read(row: &Row, prefix: &'static str) -> Result<Self, Error> {
        let columns = Columns { row, prefix };
        let status: &str = columns.get("status")?;
        Ok(Self {
            id: columns.get("job_id")?,
            kind: columns.get("job_kind")?,
            status: DurableJobStatus::parse(status).ok_or(Error::Database)?,
            payload: columns.json("payload")?.unwrap_or(Value::Null),
            progress: columns.json("progress")?.unwrap_or(Value::Null),
            result: columns.json("result")?,
            error_message: columns.get("error_message")?,
            event_context: columns.json("event_context")?,
            attempt: columns.get("attempt_count")?,
            created_at: columns.time("created_at")?.ok_or(Error::Database)?,
            started_at: columns.time("started_at")?,
            completed_at: columns.time("completed_at")?,
            updated_at: columns.time("updated_at")?.ok_or(Error::Database)?,
        })
    }
}

/// One of the parts a job was cut into.
#[derive(Debug, Clone, PartialEq)]
pub struct Unit {
    pub id: String,
    pub kind: String,
    pub payload: Value,
    /// How often it was claimed, this time included.
    pub attempt: i32,
    token: String,
}

impl Unit {
    /// Names this claim of the unit and no other, for a receipt of what it did. The
    /// next claim of it has another one, so the key by which another service is to know
    /// a request that is sent again comes from the job's or the unit's id, never from
    /// this.
    pub fn token(&self) -> &str {
        &self.token
    }

    fn read(row: &Row) -> Result<Self, Error> {
        let columns = Columns {
            row,
            prefix: "unit_",
        };
        Ok(Self {
            id: columns.get("unit_id")?,
            kind: columns.get("unit_kind")?,
            payload: columns.json("payload")?.unwrap_or(Value::Null),
            attempt: columns.get("attempt_count")?,
            token: columns.get("claim_token")?,
        })
    }
}

/// How many claims of a unit were lost in a row before the one with this token, which
/// ends with their number. One that was given back leaves no token, so the count starts
/// over. An incumbent's token ends with the same number, so the count carries on when
/// the unit passes from one kind of lane to the other.
fn lost(token: &str) -> u32 {
    let number = token.rsplit_once('~').map(|(_, number)| number.parse());
    number.and_then(Result::ok).unwrap_or(0)
}

/// What a statement returned. Nothing says a row that cannot be read stays so, so
/// that is `Error::Database`, after which its job is tried again.
struct Columns<'a> {
    row: &'a Row,
    prefix: &'static str,
}

impl<'a> Columns<'a> {
    fn get<T: FromSql<'a>>(&self, column: &str) -> Result<T, Error> {
        let name = format!("{}{column}", self.prefix);
        self.row.try_get(name.as_str()).map_err(|_| Error::Database)
    }

    fn json(&self, column: &str) -> Result<Option<Value>, Error> {
        self.get::<Option<Value>>(column)?.map_or(Ok(None), parsed)
    }

    fn time(&self, column: &str) -> Result<Option<String>, Error> {
        self.get::<Option<DateTime<Utc>>>(column)?
            .map(|at| iso_millis(at).ok_or(Error::Database))
            .transpose()
    }
}

/// `readJson` of the stores, which reads a stored text as JSON again, and takes a
/// stored null for none.
fn parsed(value: Value) -> Result<Option<Value>, Error> {
    let value = match value {
        Value::String(text) => serde_json::from_str(&text).map_err(|_| Error::Database)?,
        value => value,
    };
    Ok((!value.is_null()).then_some(value))
}

/// A parameter with the type the statements are given it as.
#[derive(Clone, Copy)]
enum Param<'a> {
    Text(&'a str),
    Maybe(Option<&'a str>),
    Int(i32),
    Flag(bool),
    Kinds(&'a [&'a str]),
}
use Param::{Flag, Int, Kinds, Maybe, Text};

fn bind<'p>(params: &'p [Param<'_>]) -> Vec<(&'p (dyn ToSql + Sync), Type)> {
    params
        .iter()
        .map(|param| -> (&'p (dyn ToSql + Sync), Type) {
            match param {
                Text(text) => (text, Type::TEXT),
                Maybe(text) => (text, Type::TEXT),
                Int(count) => (count, Type::INT4),
                Flag(flag) => (flag, Type::BOOL),
                Kinds(kinds) => (kinds, Type::TEXT_ARRAY),
            }
        })
        .collect()
}

/// Why the work on a claim stopped before its job or unit ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Halt {
    /// The claim ran out or another took it. Nothing more is written for it.
    Lost,
    /// The slice is spent or the worker is stopping. The work goes on later from
    /// what was saved.
    Pause,
    /// It cannot be done, in the words its asker reads.
    Fail(String),
    /// `Error::Handler` and `Error::State` fail the job or unit in its lane's
    /// `FAILED` words. Any other error is tried again after a wait, as
    /// `Error::Database` of a row that could not be read is, until a job claimed whole
    /// has had 10 attempts or a unit 100. Of what will never pass the work says
    /// `Error::Handler` at once, as the rest of a unit's job waits for it meanwhile.
    /// `Error::Unsettled` alone never fails a unit.
    Error(Error),
}

impl From<Error> for Halt {
    fn from(error: Error) -> Self {
        Self::Error(error)
    }
}

/// What only the write that ended a claim's job or unit returns, and what its
/// lane returns in turn.
#[derive(Debug, PartialEq, Eq)]
pub struct Ended {
    acted: bool,
    /// None for a job that only waits for its units now.
    state: Option<UnitState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnitState {
    Completed,
    /// It asked for nothing that could still be done.
    Skipped,
    Failed,
}

impl UnitState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
        }
    }
}

/// What became of a claimed job or unit, or of an open job without one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Skipped,
    Failed,
    /// Somebody else works on it, now or later.
    Released,
    /// Its units had all ended, and now it has too.
    Reconciled,
    /// Ended as failed with no claim, as it never got its units.
    Abandoned,
}

impl Outcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Skipped => "skipped",
            Self::Failed | Self::Abandoned => "failed",
            Self::Released => "released",
            Self::Reconciled => "reconciled",
        }
    }
}

impl From<UnitState> for Outcome {
    fn from(state: UnitState) -> Self {
        match state {
            UnitState::Completed => Self::Completed,
            UnitState::Skipped => Self::Skipped,
            UnitState::Failed => Self::Failed,
        }
    }
}

/// How a unit ends.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UnitEnd<'a> {
    pub state: UnitState,
    pub result: Option<&'a Value>,
    pub message: Option<&'a str>,
}

/// What a job's row says once one of its units ended.
#[derive(Debug, Clone, PartialEq)]
pub struct Parent {
    pub progress: Value,
    /// None keeps the result it has.
    pub result: Option<Value>,
    /// `Running` while it has units left. A job that failed carries the unit's
    /// message.
    pub status: DurableJobStatus,
}

/// What becomes of an open job that has no unit left to end it.
#[derive(Debug, Clone, PartialEq)]
pub enum Reconciled {
    /// It stays as it is, as one does whose units may still be being written.
    Left,
    Completed {
        progress: Value,
        /// None keeps the result it has.
        result: Option<Value>,
    },
    /// It cannot be done, in the words its asker reads.
    Failed { progress: Value, message: String },
}

/// A unit to cut a job into.
#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    pub id: String,
    pub payload: Value,
}

/// What a workflow does with the jobs and units its lane claims.
pub trait Lane {
    const SCHEDULE: Schedule;
    const JOBS: Jobs;
    /// How long a pass works before it leaves the rest to the next one. The work
    /// asks `Claim::check` between its steps, and no step may take as long as the
    /// pass has left after its slice.
    const SLICE: Duration = Duration::from_secs(5);
    /// What the asker reads when a job or unit stopped for a reason the lane has
    /// no words for.
    const FAILED: &'static str;
    /// The context that holds the terminals of the requests that may have reserved
    /// what the lane's transactions write, in whichever context they write it. Such
    /// a transaction rolls back, the reservation is settled and its work runs once
    /// more, as in `Steps::on_settling`. None for a lane that writes no listing and
    /// no item's stock: an append that meets a reservation is then
    /// `Error::Unsettled` at once.
    const TERMINALS: Option<&'static str>;

    /// How many units may be claimed at a time, by every lane together, in the workflow
    /// and in one job. For a lane that is told so by its worker; None keeps what its
    /// `Jobs` say.
    fn limits(&self) -> Option<Limits> {
        None
    }
    /// Kinds of jobs of whose units none is claimed now, asked before each claim. One
    /// this lane has claimed or parked goes on.
    fn held_back(&self) -> impl Future<Output = &'static [&'static str]> {
        async { &[] as &[&str] }
    }
    /// Runs before each claim of a pass, for work of the lane that is no job of its
    /// tables. What it did counts with the pass, but for its amounts, and its error
    /// ends the pass.
    fn before(&self, _steps: &mut Steps<'_>) -> impl Future<Output = Result<Done, Error>> {
        async { Ok(JobPass::NotDue.into()) }
    }
    /// Works through a job, from what was saved of it. It must be safe to run
    /// again from there.
    fn run(&self, _claim: &mut Claim<'_, '_>) -> impl Future<Output = Result<Ended, Halt>> {
        async { Err(Error::State.into()) }
    }
    /// Works through a unit.
    fn unit(&self, _claim: &mut Claim<'_, '_>) -> impl Future<Output = Result<Ended, Halt>> {
        async { Err(Error::State.into()) }
    }
    /// What the job says now that a unit of it ended so, read in the transaction
    /// that ended it.
    fn parent(
        &self,
        _held: &mut Held<'_, '_>,
        _ended: UnitState,
    ) -> impl Future<Output = Result<Parent, Halt>> {
        async { Err(Error::State.into()) }
    }
    /// The progress of a job that failed, which keeps what was last saved.
    fn failed(&self, job: &Record, _message: &str) -> Value {
        job.progress.clone()
    }
    /// The result of a unit that failed.
    fn unit_failed(&self, _unit: &Unit, _message: &str) -> Option<Value> {
        None
    }
    /// `FAILED` for a job, in a lane whose jobs each have words of their own.
    fn stopped(&self, _job: &Record) -> &'static str {
        Self::FAILED
    }
    /// `FAILED` for a unit of `job`, in a lane whose units have words of their own.
    fn unit_stopped(&self, _job: &Record) -> &'static str {
        Self::FAILED
    }
    /// Told of each claim's job or unit, and of each job that `reconcile` ended, once that is
    /// stored, for what the host counts (`signals`). A claim that was lost is told as released.
    /// One that the lane keeps for its next pass is not told, nor one whose pass ended with it,
    /// nor a job failed unclaimed because its attempts were used up.
    fn told(&self, _job: &Record, _outcome: Outcome) {}
    /// What becomes of a job of `Jobs::reconciled` whose units have all ended, or that
    /// has none. It runs in the transaction that then ends the job and holds its row.
    /// `Error::Handler` and `Error::State` leave the job as it is, named as failed,
    /// and any other error ends the pass.
    fn reconcile(
        &self,
        _handler: &mut Handler<'_>,
        _job: &Record,
    ) -> impl Future<Output = Result<Reconciled, Error>> {
        async { Err(Error::State) }
    }
    /// Runs in the transaction that found no job to claim whole. True when it queued
    /// one, which the lane then looks for in the same transaction. With
    /// `Jobs::whole_first` that is before every unit it claims.
    fn idle(&self, _handler: &mut Handler<'_>) -> impl Future<Output = Result<bool, Error>> {
        async { Ok(false) }
    }
    /// Runs in the transaction that fails a job for want of attempts.
    fn exhausted(
        &self,
        _handler: &mut Handler<'_>,
        _job: &Record,
    ) -> impl Future<Output = Result<(), Error>> {
        async { Ok(()) }
    }
}

/// A lane's statements and the owners it holds claims as.
struct Plan {
    target: &'static str,
    terminals: Option<&'static str>,
    jobs: Jobs,
    /// Instead of those of `jobs`.
    limits: Option<Limits>,
    sql: DurableJobLaneStatements,
    unit_sql: Option<DurableJobWorkUnitStatements>,
    owner: String,
    /// Of a claim that waits for the lane's next pass, in whichever process.
    parked: String,
    /// The kinds of the jobs whose units the lane claims.
    unit_kinds: Vec<&'static str>,
    /// Those of them it also claims whole, to cut them into units.
    cut_kinds: Vec<&'static str>,
}

/// A claimed job, or a claimed unit and its job.
type Claimed = (Record, Option<Unit>);

/// What a claiming transaction found.
#[derive(Default)]
struct Taken {
    claim: Option<Claimed>,
    /// The jobs it failed for want of attempts.
    exhausted: Vec<String>,
    /// Without a claim, the open jobs that no unit is left to end.
    ended: Vec<Record>,
}

impl Plan {
    fn of<L: Lane>(lane: &L, owner: &str) -> Result<Self, Error> {
        let plan = Self::new(&L::SCHEDULE, L::SLICE, L::JOBS, owner)?;
        let terminals = L::TERMINALS;
        Self { terminals, ..plan }.within(lane.limits())
    }

    /// With the limits its worker was told, if any. None could claim with one below 1.
    fn within(self, limits: Option<Limits>) -> Result<Self, Error> {
        match limits {
            Some(of) if of.workflow < 1 || of.job < 1 => Err(Error::Identity),
            limits => Ok(Self { limits, ..self }),
        }
    }

    /// The limits for a claim of these units.
    fn limits_of(&self, units: &Units) -> Limits {
        self.limits.unwrap_or(Limits {
            workflow: units.workflow_limit,
            job: units.job_limit,
        })
    }

    /// `Error::Identity` for a lane that is not well formed.
    fn new(schedule: &Schedule, slice: Duration, jobs: Jobs, owner: &str) -> Result<Self, Error> {
        let units = jobs.units.as_ref();
        let of_units = jobs.unit_claims().flat_map(|units| units.kinds);
        let unit_kinds: Vec<_> = of_units.copied().collect();
        let cut = |kind: &&&str| unit_kinds.contains(*kind);
        let cut_kinds: Vec<_> = jobs.kinds.iter().filter(cut).copied().collect();
        let well_formed = schedule.pass_timeout < CLAIM
            && !slice.is_zero()
            && slice <= schedule.pass_timeout / 2
            && (units.is_some() || !jobs.kinds.is_empty())
            && !(jobs.whole_first && !cut_kinds.is_empty())
            && jobs.unit_claims().all(|claims| {
                !claims.kinds.is_empty()
                    && claims.workflow_limit > 0
                    && claims.job_limit > 0
                    && units.is_some_and(|units| units.table == claims.table)
            })
            && jobs
                .reconciled
                .iter()
                .all(|kind| jobs.unit_claims().any(|units| units.kinds.contains(kind)));
        if !well_formed {
            return Err(Error::Identity);
        }
        let sql = DurableJobLaneStatements::new(jobs.jobs, jobs.events, jobs.channel);
        let unit_sql = units.map(|units| DurableJobWorkUnitStatements::new(jobs.jobs, units.table));
        Ok(Self {
            target: schedule.target,
            terminals: None,
            limits: None,
            sql: sql.map_err(|_| Error::Identity)?,
            unit_sql: unit_sql.transpose().map_err(|_| Error::Identity)?,
            owner: format!("{owner}:{}", schedule.name),
            parked: format!("parked:{}", schedule.name),
            cut_kinds,
            unit_kinds,
            jobs,
        })
    }

    fn units(&self) -> Result<&DurableJobWorkUnitStatements, Error> {
        self.unit_sql.as_ref().ok_or(Error::State)
    }

    /// What this lane parked, held under its own name again.
    async fn resume(&self, handler: &Handler<'_>) -> Result<Option<Claimed>, Error> {
        let (owner, parked, ttl) = (Text(&self.owner), Text(&self.parked), Text(CLAIM_MS));
        if !self.jobs.kinds.is_empty() {
            let resumed = [parked, owner, ttl, Kinds(self.jobs.kinds)];
            if let Some(row) = first(handler, &self.sql.resume, &resumed).await? {
                return Ok(Some((Record::read(&row, "")?, None)));
            }
        }
        if let Some(sql) = &self.unit_sql {
            let resumed = [parked, owner, ttl, Kinds(&self.unit_kinds)];
            if let Some(row) = first(handler, &sql.resume, &resumed).await? {
                return Ok(Some((Record::read(&row, "job_")?, Some(Unit::read(&row)?))));
            }
        }
        Ok(None)
    }

    /// Hands off one claim this lane parked, and returns its job. None once there is
    /// none left.
    async fn give_back(
        &self,
        lane: &impl Lane,
        handler: &mut Handler<'_>,
    ) -> Result<Option<Record>, Error> {
        let Some((job, unit)) = self.resume(handler).await? else {
            return Ok(None);
        };
        let mut held = Held {
            handler,
            plan: self,
            job: &job,
            unit: unit.as_ref(),
            next: &mut None,
        };
        match held.leave(lane, &Step::HandOff).await {
            Ok(()) => Ok(Some(job)),
            Err(Halt::Error(error)) => Err(error),
            Err(_) => Err(Error::State),
        }
    }

    /// The unit to claim next of jobs of `kinds`, whatever the limits: its job's id,
    /// its own, and the token for that claim. None while each of them waits.
    async fn next(
        &self,
        handler: &Handler<'_>,
        kinds: &[&str],
    ) -> Result<Option<(String, String, String)>, Error> {
        let (base, cap) = DurableJobAcquirePolicy::default().backoff();
        let free = [Kinds(kinds), Int(base), Int(cap)];
        let Some(row) = first(handler, &self.units()?.next, &free).await? else {
            return Ok(None);
        };
        let columns = Columns {
            row: &row,
            prefix: "",
        };
        let token = handler.mint("durable-job-claim").await?;
        let token = match columns.get::<Option<&str>>("claim_token")? {
            Some(last) => format!("{token}~{}", lost(last).saturating_add(1)),
            None => token,
        };
        Ok(Some((
            columns.get("job_id")?,
            columns.get("unit_id")?,
            token,
        )))
    }

    /// The next claim: what this lane parked, then a unit, then a whole job, or the
    /// last two the other way round (`Jobs::whole_first`).
    async fn claim(
        &self,
        lane: &impl Lane,
        handler: &mut Handler<'_>,
        held_back: &[&str],
    ) -> Result<Taken, Error> {
        let mut taken = Taken::default();
        if let Some(claim) = self.resume(handler).await? {
            taken.claim = Some(claim);
        } else if self.jobs.whole_first {
            self.claim_whole(lane, handler, &mut taken).await?;
            if taken.claim.is_none() {
                taken.claim = self.claim_unit(handler, held_back).await?;
            }
        } else {
            taken.claim = self.claim_unit(handler, held_back).await?;
            if taken.claim.is_none() {
                self.claim_whole(lane, handler, &mut taken).await?;
            }
        }
        Ok(taken)
    }

    async fn claim_unit(
        &self,
        handler: &mut Handler<'_>,
        held_back: &[&str],
    ) -> Result<Option<Claimed>, Error> {
        let Some(sql) = &self.unit_sql else {
            return Ok(None);
        };
        for units in self.jobs.unit_claims() {
            let kinds = units.kinds.iter().copied();
            let kinds: Vec<&str> = kinds.filter(|kind| !held_back.contains(kind)).collect();
            if kinds.is_empty() {
                continue;
            }
            let Some((job, unit, token)) = self.next(handler, &kinds).await? else {
                continue;
            };
            let limits = self.limits_of(units);
            let claimed = [
                Text(&self.owner),
                Text(&token),
                Text(CLAIM_MS),
                Int(limits.workflow),
                Int(limits.job),
                Kinds(&kinds),
                Maybe(Some(&job)),
                Maybe(Some(&unit)),
            ];
            if let Some(row) = first(handler, &sql.claim, &claimed).await? {
                let job = Record::read(&row, "job_")?;
                self.publish(handler, DURABLE_JOB_WORK_UNITS_SOURCE, &job)
                    .await?;
                return Ok(Some((job, Some(Unit::read(&row)?))));
            }
        }
        Ok(None)
    }

    /// Claims a job whole, and fails those that ran out of attempts. It claims none
    /// while units of one it could cut wait for room, or theirs would spend its
    /// attempts on being cut again.
    async fn claim_whole(
        &self,
        lane: &impl Lane,
        handler: &mut Handler<'_>,
        taken: &mut Taken,
    ) -> Result<(), Error> {
        let cut = &self.cut_kinds;
        if self.jobs.kinds.is_empty()
            || (!cut.is_empty() && self.next(handler, cut).await?.is_some())
        {
            return Ok(());
        }
        let policy = DurableJobAcquirePolicy::default();
        let (base, cap) = policy.backoff();
        let attempts = policy.max_attempts();
        let kinds = Kinds(self.jobs.kinds);
        let spent = [kinds, Int(attempts), Text(DURABLE_JOB_EXHAUSTED_REASON)];
        for row in handler
            .query_typed(&self.sql.exhaust, &bind(&spent))
            .await?
        {
            let job = Record::read(&row, "")?;
            self.publish(handler, DURABLE_JOB_STORE_SOURCE, &job)
                .await?;
            lane.exhausted(handler, &job).await?;
            taken.exhausted.push(job.id);
        }
        let claimed = [
            Text(&self.owner),
            Text(CLAIM_MS),
            kinds,
            Int(attempts),
            Int(base),
            Int(cap),
        ];
        let mut row = first(handler, &self.sql.claim, &claimed).await?;
        if row.is_none() && lane.idle(handler).await? {
            row = first(handler, &self.sql.claim, &claimed).await?;
        }
        if let Some(row) = row {
            let job = Record::read(&row, "")?;
            self.publish(handler, DURABLE_JOB_STORE_SOURCE, &job)
                .await?;
            taken.claim = Some((job, None));
        }
        Ok(())
    }

    /// `claim`, or the jobs that `reconcile` may end when there is none to take.
    async fn take(
        &self,
        lane: &impl Lane,
        handler: &mut Handler<'_>,
        held_back: &[&str],
    ) -> Result<Taken, Error> {
        let mut taken = self.claim(lane, handler, held_back).await?;
        if taken.claim.is_none() && !self.jobs.reconciled.is_empty() {
            let sql = &self.units()?.ended_parents;
            let listed = [Kinds(self.jobs.reconciled), Kinds(self.jobs.kinds)];
            for row in handler.query_typed(sql, &bind(&listed)).await? {
                taken.ended.push(Record::read(&row, "job_")?);
            }
        }
        Ok(taken)
    }

    /// Ends a job as its lane says, unless it has ended or been given a unit since it
    /// was listed. None when it did not.
    async fn reconcile(
        &self,
        lane: &impl Lane,
        handler: &mut Handler<'_>,
        job: &Record,
    ) -> Result<Option<Outcome>, Error> {
        let (sql, id) = (self.units()?, Text(&job.id));
        if first(handler, &sql.lock_open_parent, &[id])
            .await?
            .is_none()
            || count(first(handler, &sql.open_units, &[id]).await?)? != 0
        {
            return Ok(None);
        }
        let (source, prefix, row, outcome) = match lane.reconcile(handler, job).await? {
            Reconciled::Left => return Ok(None),
            Reconciled::Completed { progress, result } => {
                let progress = js::stringify(&progress);
                let result = result.as_ref().map(js::stringify);
                let told = [id, Text(&progress), Maybe(result.as_deref()), Flag(true)];
                let row = first(handler, &sql.conclude_parent, &told).await?;
                let outcome = Outcome::Reconciled;
                (DURABLE_JOB_WORK_UNITS_SOURCE, "job_", row, outcome)
            }
            Reconciled::Failed { progress, message } => {
                let progress = js::stringify(&progress);
                let open = Kinds(&["queued", "running"]);
                let told = [id, Text(&progress), Text(&message), open];
                let row = first(handler, &self.sql.cancel, &told).await?;
                (DURABLE_JOB_STORE_SOURCE, "", row, Outcome::Abandoned)
            }
        };
        let Some(row) = row else {
            return Ok(None);
        };
        let job = Record::read(&row, prefix)?;
        self.publish(handler, source, &job).await?;
        Ok(Some(outcome))
    }

    /// Appends what a job's readers are told of it now and wakes those who wait.
    async fn publish(
        &self,
        handler: &Handler<'_>,
        source: &str,
        job: &Record,
    ) -> Result<(), Error> {
        let snapshot = js::stringify(&(self.jobs.snapshot)(job));
        let event = [Text(&job.id), Text(&snapshot)];
        let row = first(handler, &self.sql.append, &event).await?;
        let sequence = count(row)?;
        let notice = now()
            .ok()
            .and_then(|at| durable_job_event_notice(source, &job.id, sequence, &at))
            .ok_or(Error::Database)?;
        let wake = [Text(self.jobs.channel), Text(&notice)];
        first(handler, NOTIFY, &wake).await.map(|_| ())
    }

    /// Whether the claim is still held, now for as long again.
    async fn renew(
        &self,
        handler: &Handler<'_>,
        job: &Record,
        unit: Option<&Unit>,
    ) -> Result<bool, Error> {
        let (id, owner, ttl) = (Text(&job.id), Text(&self.owner), Text(CLAIM_MS));
        let renewed = match unit {
            None => {
                let claim = [id, owner, ttl];
                handler.execute_typed(&self.sql.renew, &bind(&claim)).await
            }
            Some(unit) => {
                let claim = [id, Text(&unit.id), owner, ttl, Text(&unit.token)];
                let sql = &self.units()?.renew;
                handler.execute_typed(sql, &bind(&claim)).await
            }
        };
        renewed.map(|rows| rows != 0)
    }
}

async fn first(
    handler: &Handler<'_>,
    sql: &str,
    params: &[Param<'_>],
) -> Result<Option<Row>, Error> {
    let rows = handler.query_typed(sql, &bind(params)).await?;
    Ok(rows.into_iter().next())
}

/// The first column of the one row a statement returns.
fn count(row: Option<Row>) -> Result<i32, Error> {
    row.and_then(|row| row.try_get(0).ok())
        .ok_or(Error::Database)
}

/// One transaction of a claim that it renewed, on the lane's own context. What
/// it writes to the job or unit commits with the rest of its work, and
/// `Halt::Lost` means the claim was gone after all.
pub struct Held<'a, 'h> {
    handler: &'a mut Handler<'h>,
    plan: &'a Plan,
    job: &'a Record,
    unit: Option<&'a Unit>,
    /// The job as this transaction leaves it.
    next: &'a mut Option<Record>,
}

impl<'h> Deref for Held<'_, 'h> {
    type Target = Handler<'h>;
    fn deref(&self) -> &Handler<'h> {
        self.handler
    }
}

impl<'h> DerefMut for Held<'_, 'h> {
    fn deref_mut(&mut self) -> &mut Handler<'h> {
        self.handler
    }
}

impl<'a> Held<'a, '_> {
    pub fn job(&self) -> &Record {
        self.next.as_ref().unwrap_or(self.job)
    }

    pub fn unit(&self) -> Option<&Unit> {
        self.unit
    }

    /// Saves how far a job has come. Without a result it keeps the one it has.
    pub async fn save(&mut self, progress: &Value, result: Option<&Value>) -> Result<(), Halt> {
        let (progress, result) = (js::stringify(progress), result.map(js::stringify));
        let (id, owner) = (&self.job.id, &self.plan.owner);
        let saved = [
            Text(id),
            Text(owner),
            Text(&progress),
            Maybe(result.as_deref()),
            Text(CLAIM_MS),
        ];
        self.write(&self.plan.sql.update, &saved).await
    }

    pub async fn complete(&mut self, progress: &Value, result: &Value) -> Result<Ended, Halt> {
        let (progress, result) = (js::stringify(progress), js::stringify(result));
        let (id, owner) = (&self.job.id, &self.plan.owner);
        let done = [Text(id), Text(owner), Text(&progress), Text(&result)];
        self.write(&self.plan.sql.complete, &done).await?;
        Ok(Ended {
            acted: true,
            state: Some(UnitState::Completed),
        })
    }

    /// Fails a job with a message its asker reads.
    pub async fn fail(&mut self, progress: &Value, message: &str) -> Result<Ended, Halt> {
        let progress = js::stringify(progress);
        let (id, owner) = (&self.job.id, &self.plan.owner);
        let failed = [Text(id), Text(owner), Text(&progress), Text(message)];
        self.write(&self.plan.sql.fail, &failed).await?;
        Ok(Ended {
            acted: true,
            state: Some(UnitState::Failed),
        })
    }

    /// Cuts a job into units of `kind`. A unit it already has stays as it is.
    pub async fn cut(&mut self, kind: &str, parts: &[Part]) -> Result<(), Halt> {
        let units = self.whole()?;
        let parts = parts
            .iter()
            .map(|part| json!({"unit_id": part.id, "unit_kind": kind, "payload": part.payload}));
        let parts = js::stringify(&parts.collect());
        let cut = [Text(&self.job.id), Text(&parts)];
        self.handler
            .execute_typed(&units.enqueue, &bind(&cut))
            .await?;
        Ok(())
    }

    /// Whether every unit of a job has ended. None can end after this until the
    /// transaction does, as the claim's renewal holds the job's row.
    pub async fn all_ended(&self) -> Result<bool, Halt> {
        let job = [Text(&self.job.id)];
        let open = first(self.handler, &self.whole()?.open_units, &job).await?;
        Ok(count(open)? == 0)
    }

    /// Writes what a job says now that all its units have ended, and gives up its
    /// claim. Only `Completed` ends it.
    pub async fn conclude(&mut self, parent: &Parent) -> Result<Ended, Halt> {
        let completed = match parent.status {
            DurableJobStatus::Completed => true,
            DurableJobStatus::Running => false,
            DurableJobStatus::Queued | DurableJobStatus::Failed => return Err(Error::State.into()),
        };
        let sql = &self.whole()?.conclude_parent;
        let progress = js::stringify(&parent.progress);
        let result = parent.result.as_ref().map(js::stringify);
        let (id, result) = (Text(&self.job.id), Maybe(result.as_deref()));
        let told = [id, Text(&progress), result, Flag(completed)];
        self.tell(sql, &told).await?;
        Ok(Ended {
            acted: true,
            state: completed.then_some(UnitState::Completed),
        })
    }

    /// Puts a job that was cut into units back in the queue, its attempt counted:
    /// the first claim of a unit starts it again.
    pub async fn requeue(&mut self) -> Result<Ended, Halt> {
        let (base, cap) = DurableJobAcquirePolicy::default().backoff();
        let progress = js::stringify(&self.job().progress);
        let (id, owner) = (&self.job.id, &self.plan.owner);
        let given = [
            Text(id),
            Text(owner),
            Text(&progress),
            Maybe(None),
            Int(base),
            Int(cap),
        ];
        self.write(&self.plan.sql.release, &given).await?;
        Ok(Ended {
            acted: true,
            state: None,
        })
    }

    /// The statements on the units of a job that is claimed whole.
    fn whole(&self) -> Result<&'a DurableJobWorkUnitStatements, Error> {
        if self.unit.is_some() {
            return Err(Error::State);
        }
        self.plan.units()
    }

    /// Ends a unit, and writes to its job what `Lane::parent` then says of it. A
    /// job that has already ended stays as it is.
    pub async fn finish(&mut self, lane: &impl Lane, end: UnitEnd<'_>) -> Result<Ended, Halt> {
        let unit = self.unit.ok_or(Error::State)?;
        let sql = self.plan.units()?;
        let result = end.result.map(js::stringify);
        let (id, owner) = (&self.job.id, &self.plan.owner);
        let ended = [
            Text(id),
            Text(&unit.id),
            Text(owner),
            Text(&unit.token),
            Text(end.state.as_str()),
            Maybe(result.as_deref()),
            Maybe(end.message),
        ];
        if first(self.handler, &sql.finish, &ended).await?.is_none() {
            return Err(Halt::Lost);
        }
        let open = first(self.handler, &sql.lock_open_parent, &[Text(id)]).await?;
        if open.is_some() {
            let parent = lane.parent(self, end.state).await?;
            let (completed, failed) = match parent.status {
                DurableJobStatus::Running => (false, false),
                DurableJobStatus::Completed => (true, false),
                DurableJobStatus::Failed => (false, true),
                DurableJobStatus::Queued => return Err(Error::State.into()),
            };
            let progress = js::stringify(&parent.progress);
            let result = parent.result.as_ref().map(js::stringify);
            let told = [
                Text(id),
                Text(&progress),
                Maybe(result.as_deref()),
                Flag(completed),
                Flag(failed),
                Maybe(end.message),
            ];
            self.tell(&sql.update_parent, &told).await?;
        }
        Ok(Ended {
            acted: end.state != UnitState::Skipped,
            state: Some(end.state),
        })
    }

    /// One statement on the claimed job, and what its readers are told of it.
    async fn write(&mut self, sql: &str, params: &[Param<'_>]) -> Result<(), Halt> {
        if self.unit.is_some() {
            return Err(Error::State.into());
        }
        let row = first(self.handler, sql, params).await?.ok_or(Halt::Lost)?;
        let job = Record::read(&row, "")?;
        self.plan
            .publish(self.handler, DURABLE_JOB_STORE_SOURCE, &job)
            .await?;
        *self.next = Some(job);
        Ok(())
    }

    /// One statement on the job of a claimed unit, and what its readers are told
    /// if it changed the job.
    async fn tell(&mut self, sql: &str, params: &[Param<'_>]) -> Result<(), Halt> {
        if let Some(row) = first(self.handler, sql, params).await? {
            let job = Record::read(&row, "job_")?;
            self.plan
                .publish(self.handler, DURABLE_JOB_WORK_UNITS_SOURCE, &job)
                .await?;
            *self.next = Some(job);
        }
        Ok(())
    }

    /// Leaves the claim after its work stopped.
    async fn leave<L: Lane>(&mut self, lane: &L, step: &Step) -> Result<(), Halt> {
        let plan = self.plan;
        let (id, owner) = (Text(&self.job.id), Text(&plan.owner));
        match (step, self.unit) {
            (Step::Park, None) => {
                let attempts = Int(DurableJobAcquirePolicy::default().max_attempts());
                let kept = [id, owner, Text(CLAIM_MS), Text(&plan.parked), attempts];
                let kept = self.execute_typed(&plan.sql.park, &bind(&kept)).await?;
                return if kept == 0 { Err(Halt::Lost) } else { Ok(()) };
            }
            (Step::Park, Some(unit)) => {
                let kept = [
                    id,
                    Text(&unit.id),
                    owner,
                    Text(&unit.token),
                    Text(CLAIM_MS),
                    Text(&plan.parked),
                ];
                let kept = self
                    .execute_typed(&plan.units()?.park, &bind(&kept))
                    .await?;
                return if kept == 0 { Err(Halt::Lost) } else { Ok(()) };
            }
            (Step::HandOff, None) => {
                let delay = DURABLE_JOB_HANDOFF_DELAY_MS.to_string();
                let given = [id, owner, Text(&delay)];
                self.write(&plan.sql.hand_off, &given).await?;
            }
            (Step::Release, None) => {
                self.requeue().await?;
            }
            (Step::HandOff | Step::Release, Some(unit)) => {
                let sql = plan.units()?;
                let given = [id, Text(&unit.id), owner, Text(&unit.token)];
                if self.execute_typed(&sql.release, &bind(&given)).await? == 0 {
                    return Err(Halt::Lost);
                }
                // A job that waits with its unit goes on running, so that no lane
                // claims it whole meanwhile (`DurableJobWorkUnitStatements::next`).
                if *step == Step::HandOff {
                    let job = [Text(&self.job.id)];
                    first(self.handler, &sql.lock_parent, &job).await?;
                    self.tell(&sql.requeue_idle_parent, &job).await?;
                }
            }
            (Step::Fail(message), None) => {
                let stopped = lane.stopped(self.job());
                let message = message.as_deref().unwrap_or(stopped);
                let progress = lane.failed(self.job(), message);
                self.fail(&progress, message).await?;
            }
            (Step::Fail(message), Some(unit)) => {
                let stopped = lane.unit_stopped(self.job());
                let message = message.as_deref().unwrap_or(stopped);
                let result = lane.unit_failed(unit, message);
                let end = UnitEnd {
                    state: UnitState::Failed,
                    result: result.as_ref(),
                    message: Some(message),
                };
                self.finish(lane, end).await?;
            }
        }
        Ok(())
    }
}

/// How a claim is left whose work stopped.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Step {
    /// The lane keeps it for its next pass.
    Park,
    /// Back in the queue for whoever comes next, a whole job with its attempt
    /// refunded.
    HandOff,
    /// Back in the queue with its attempt counted, to be tried again after a wait.
    Release,
    /// In these words, or in the lane's own.
    Fail(Option<String>),
}

impl Step {
    fn outcome(&self) -> Option<Outcome> {
        match self {
            Self::Park => None,
            Self::HandOff | Self::Release => Some(Outcome::Released),
            Self::Fail(_) => Some(Outcome::Failed),
        }
    }
}

/// What became of a claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fate {
    /// Its work ended it, or said why it cannot be done.
    Ended {
        acted: bool,
    },
    Lost,
    /// Its work goes on later.
    Kept,
    /// For a reason the lane has no words for, for good or until its wait is over.
    Failed,
}

/// What to do with a claim whose work stopped, or nothing for one that was lost. One is
/// `spent` that is of a unit tried `UNIT_ATTEMPTS` times. `Error::Drain` and
/// `Error::Lease` end the pass where it is: the claim is then left to expire.
fn after(halt: Halt, stopping: bool, spent: bool) -> Result<Option<(Step, Fate)>, Error> {
    Ok(Some(match halt {
        Halt::Lost => return Ok(None),
        Halt::Pause if stopping => (Step::HandOff, Fate::Kept),
        Halt::Pause => (Step::Park, Fate::Kept),
        Halt::Fail(words) => (Step::Fail(Some(words)), Fate::Ended { acted: true }),
        Halt::Error(error @ (Error::Drain | Error::Lease)) => return Err(error),
        Halt::Error(Error::Handler | Error::State) => (Step::Fail(None), Fate::Failed),
        // A reservation ends when its request does, however long that takes.
        Halt::Error(Error::Unsettled) => (Step::Release, Fate::Failed),
        Halt::Error(_) if spent => (Step::Fail(None), Fate::Failed),
        Halt::Error(_) => (Step::Release, Fate::Failed),
    }))
}

/// A job or unit this lane has claimed, and the transactions it is worked in.
pub struct Claim<'a, 's> {
    steps: &'a mut Steps<'s>,
    plan: &'a Plan,
    until: Instant,
    job: Record,
    unit: Option<Unit>,
}

impl<'s> Claim<'_, 's> {
    /// The job as it was last saved.
    pub fn job(&self) -> &Record {
        &self.job
    }

    pub fn unit(&self) -> Option<&Unit> {
        self.unit.as_ref()
    }

    /// Asked between two steps of the work: `Halt::Pause` once the slice is spent
    /// or the worker is stopping. Ask it only after a step that got further, or
    /// work whose first step outlasts the slice starts over forever.
    pub fn check(&self) -> Result<(), Halt> {
        if stopping() || Instant::now() >= self.until {
            return Err(Halt::Pause);
        }
        Ok(())
    }

    /// `check` for work that has to read and plan again when it goes on: it has a
    /// `limit` of its own, from when it `began`, whatever the slice's jobs before it
    /// took. The pass's own timeout must leave room for it.
    pub fn check_since(&self, began: Instant, limit: Duration) -> Result<(), Halt> {
        if stopping() || began.elapsed() >= limit {
            return Err(Halt::Pause);
        }
        Ok(())
    }

    /// One transaction on the lane's own context, which renews the claim first.
    /// Nothing of it is kept unless its work succeeds. That may run twice
    /// (`Lane::TERMINALS`), and what is still reserved then is `Error::Unsettled`.
    pub async fn on<T>(
        &mut self,
        work: impl AsyncFn(&mut Held<'_, '_>) -> Result<T, Halt>,
    ) -> Result<T, Halt> {
        self.transact(true, work).await
    }

    /// `on`, whether or not the worker still holds the lane's lease, to record
    /// what a call outside the database did. It is `Halt::Lost` for a claim
    /// another has taken, whose work must find out for itself what was done.
    pub async fn settle<T>(
        &mut self,
        work: impl AsyncFn(&mut Held<'_, '_>) -> Result<T, Halt>,
    ) -> Result<T, Halt> {
        self.transact(false, work).await
    }

    /// Holds the claim for its full time again, before a call outside the
    /// database.
    pub async fn renew(&mut self) -> Result<(), Halt> {
        self.on(async |_: &mut Held<'_, '_>| Ok(())).await
    }

    /// `renew`, and then the pass's own transactions, for work that a scheduled job
    /// does as well. Those do not renew the claim, whose time outlasts the pass, and
    /// they commit apart from all the lane saves, so the work must be safe to repeat.
    pub async fn steps(&mut self) -> Result<&mut Steps<'s>, Halt> {
        self.renew().await?;
        Ok(self.steps)
    }

    /// `on` for another context the host has named, with the claim renewed before
    /// it. It commits apart from all the lane saves and its end may stay unknown, so
    /// its work must be safe to repeat.
    pub async fn elsewhere<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFn(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Halt> {
        if context == self.plan.target {
            return Err(Error::State.into());
        }
        self.renew().await?;
        let terminals = self.plan.terminals;
        let done = self.steps.run_settling(context, terminals, true, work);
        Ok(done.await?)
    }

    async fn transact<T>(
        &mut self,
        leased: bool,
        work: impl AsyncFn(&mut Held<'_, '_>) -> Result<T, Halt>,
    ) -> Result<T, Halt> {
        let (plan, job, unit) = (self.plan, &self.job, self.unit.as_ref());
        let (mut next, mut halt) = (None, None);
        let renewed = async |handler: &mut Handler<'_>| {
            // Not as a run that rolled back left it.
            next = None;
            let result = match plan.renew(handler, job, unit).await {
                Ok(true) => {
                    let mut held = Held {
                        handler,
                        plan,
                        job,
                        unit,
                        next: &mut next,
                    };
                    work(&mut held).await
                }
                Ok(false) => Err(Halt::Lost),
                Err(error) => Err(error.into()),
            };
            result.map_err(|why| {
                let undone = undoes(&why);
                halt = (undone == Error::State).then_some(why);
                undone
            })
        };
        let result = self
            .steps
            .run_settling(plan.target, plan.terminals, leased, renewed)
            .await;
        match result {
            Ok(done) => {
                if let Some(job) = next {
                    self.job = job;
                }
                Ok(done)
            }
            Err(Error::State) => Err(halt.unwrap_or(Error::State.into())),
            // How the transaction ended outweighs why its work wanted it to.
            Err(error) => Err(error.into()),
        }
    }

    /// Works through the claim, and leaves it if the work did not end it.
    async fn work<L: Lane>(&mut self, lane: &L) -> Result<Fate, Error> {
        let worked = match self.unit.as_ref().map(|unit| lost(&unit.token)) {
            Some(claims) if claims >= LOST_CLAIMS => Err(Error::Handler.into()),
            Some(_) => lane.unit(self).await,
            None => lane.run(self).await,
        };
        let (fate, outcome) = match worked {
            Ok(Ended { acted, state }) => (Fate::Ended { acted }, state.map(Outcome::from)),
            Err(halt) => self.halted(lane, halt).await?,
        };
        if let Some(outcome) = outcome {
            lane.told(&self.job, outcome);
        }
        Ok(fate)
    }

    async fn halted<L: Lane>(
        &mut self,
        lane: &L,
        halt: Halt,
    ) -> Result<(Fate, Option<Outcome>), Error> {
        // The incumbent releases a claim it has lost, and counts it so.
        const LOST: (Fate, Option<Outcome>) = (Fate::Lost, Some(Outcome::Released));
        let unit = self.unit.as_ref();
        let spent = unit.is_some_and(|unit| unit.attempt >= UNIT_ATTEMPTS);
        let Some((step, fate)) = after(halt, stopping(), spent)? else {
            return Ok(LOST);
        };
        let left = self
            .on(async |held: &mut Held<'_, '_>| held.leave(lane, &step).await)
            .await;
        match left {
            Ok(()) => Ok((fate, step.outcome())),
            Err(Halt::Lost) => Ok(LOST),
            Err(Halt::Error(error)) => Err(error),
            Err(Halt::Pause | Halt::Fail(_)) => Err(Error::State),
        }
    }
}

/// What rolls back a transaction whose work stopped. Only `Error::Unsettled` has
/// the reservations settled that its append met.
fn undoes(halt: &Halt) -> Error {
    match halt {
        Halt::Error(Error::Unsettled) => Error::Unsettled,
        _ => Error::State,
    }
}

/// What a pass did, in the counts the worker reads: `due` are the claims it took
/// and the jobs it failed for want of attempts.
#[derive(Debug, Default)]
struct Tally {
    due: u64,
    ran: u64,
    acted: u64,
    failed: Vec<Failed>,
}

impl Tally {
    fn claimed(&mut self, job: &str, fate: Fate) {
        self.due += 1;
        let acted = match fate {
            Fate::Ended { acted } => acted,
            Fate::Kept => true,
            Fate::Lost => return,
            Fate::Failed => return self.failed(job),
        };
        self.ran += 1;
        self.acted += u64::from(acted);
    }

    /// Counts a job that failed without a claim.
    fn unclaimed(&mut self, job: &str) {
        self.due += 1;
        self.failed(job);
    }

    /// Counts what came of a job that no unit was left to end. An error that is not
    /// about that job ends the pass.
    fn reconciled(&mut self, job: &str, ended: Result<bool, Error>) -> Result<(), Error> {
        match ended {
            Ok(false) => {}
            Ok(true) => self.claimed(job, Fate::Ended { acted: true }),
            Err(Error::Handler | Error::State) => self.unclaimed(job),
            Err(error) => return Err(error),
        }
        Ok(())
    }

    /// Counts what `Lane::before` did, and returns whether that was anything.
    fn add(&mut self, done: Done) -> bool {
        let JobPass::Ran { due, ran, acted } = done.pass else {
            return false;
        };
        self.due += due;
        self.ran += ran;
        self.acted += acted;
        self.failed.extend(done.failed);
        due != 0
    }

    /// Names a job once, however many of its units failed.
    fn failed(&mut self, job: &str) {
        let item = named(job);
        if self.failed.iter().all(|failed| failed.item != item) {
            self.failed.push(Failed { item, code: None });
        }
    }

    fn done(self) -> Done {
        let Self {
            due,
            ran,
            acted,
            failed,
        } = self;
        Done {
            failed,
            ..JobPass::Ran { due, ran, acted }.into()
        }
    }
}

/// A job's id as the worker's reply may name it.
fn named(job: &str) -> String {
    let kept = |c: char| c.is_ascii_alphanumeric() || "._-".contains(c);
    let name: String = job
        .chars()
        .map(|c| if kept(c) { c } else { '_' })
        .take(96)
        .collect();
    if name.is_empty() { "_".into() } else { name }
}

/// One pass of a lane, at most once in `interval_ms`. `Done::failed` names the
/// jobs that failed for a reason their lane has no words for, or wait for another
/// attempt because of one.
///
/// `target` is the context the lane's schedule names and `control` the control
/// plane's; the host must have named every other one. Lanes of one workflow each
/// have a schedule of their own name.
///
/// Once the worker is stopping, a pass only gives back what the lane parked.
pub async fn run_lane_fenced<L: Lane>(
    lane: &L,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let plan = Plan::of(lane, owner)?;
    if stopping() {
        return hand_back(lane, &plan, target).await;
    }
    let work = async |steps: &mut Steps<'_>| pass(lane, &plan, steps).await;
    run_steps_fenced(&L::SCHEDULE, interval_ms, target, control, owner, work).await
}

/// Gives back every claim this lane parked. It needs neither the lane's lease nor
/// its schedule: a claim is parked only until someone locks its row and changes the
/// owner, so another pass of the lane that is under way keeps what it has resumed.
async fn hand_back<L: Lane>(lane: &L, plan: &Plan, target: Endpoint<'_>) -> Result<Done, Error> {
    let session = Session::open(target).await?;
    let client = session.db.client();
    let transactions = Transactions::new(&L::SCHEDULE, client, plan.target, &|| true);
    let mut tally = Tally::default();
    let give = async |handler: &mut Handler<'_>| plan.give_back(lane, handler).await;
    while let Some(job) = transactions.run(&give).await? {
        lane.told(&job, Outcome::Released);
        tally.claimed(&job.id, Fate::Kept);
    }
    Ok(tally.done())
}

async fn pass<L: Lane>(lane: &L, plan: &Plan, steps: &mut Steps<'_>) -> Result<Done, Error> {
    let until = Instant::now() + L::SLICE;
    let mut tally = Tally::default();
    while !stopping() && Instant::now() < until {
        let more = tally.add(lane.before(steps).await?);
        if stopping() {
            break;
        }
        let held_back = lane.held_back().await;
        let take = async |handler: &mut Handler<'_>| plan.take(lane, handler, held_back).await;
        let taken = steps
            .run_settling(plan.target, plan.terminals, true, take)
            .await?;
        for job in &taken.exhausted {
            tally.unclaimed(job);
        }
        let Some((job, unit)) = taken.claim else {
            if more {
                continue;
            }
            for job in &taken.ended {
                if stopping() || Instant::now() >= until {
                    break;
                }
                let end =
                    async |handler: &mut Handler<'_>| plan.reconcile(lane, handler, job).await;
                let ended = steps
                    .run_settling(plan.target, plan.terminals, true, end)
                    .await;
                if let Ok(Some(outcome)) = ended {
                    lane.told(job, outcome);
                }
                tally.reconciled(&job.id, ended.map(|outcome| outcome.is_some()))?;
            }
            break;
        };
        let id = job.id.clone();
        let mut claim = Claim {
            steps: &mut *steps,
            plan,
            until,
            job,
            unit,
        };
        let fate = claim.work(lane).await?;
        tally.claimed(&id, fate);
        if fate == Fate::Kept {
            break;
        }
    }
    Ok(tally.done())
}

#[cfg(test)]
#[path = "lane_tests.rs"]
mod tests;
