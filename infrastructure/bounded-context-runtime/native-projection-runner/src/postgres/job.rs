//! A scheduled worker job: work the incumbent's worker runs on an interval
//! rather than for a fact (`createScheduledJobRunner`). A pass holds the job's
//! lease, claims its schedule in the control plane as the incumbent's worker
//! does, and runs each due item in a transaction of its own.
//!
//! The lease name and the schedule row are the incumbent's, so while both
//! workers know a job only one of them runs it for each interval.
use super::{
    Audit, Endpoint, Error, Handler, Session,
    append::{Append, Context, Decided},
    lease::held,
};
use crate::Replay;
use chase_sets_platform_runtime::WorkerLeaseWork;
use serde_json::Value;
use std::future::Future;
use std::num::NonZeroU32;
use std::time::{Duration, Instant};
use tokio_postgres::{Client, error::SqlState};

// `claimScheduledRunner` and `recordScheduledRunnerCompleted` of
// platform-runtime/control-plane.ts.
pub(super) const ENROL: &str = "INSERT INTO platform_scheduled_runners (runner_name, interval_ms, next_run_at, updated_at) VALUES ($1, $2, now(), now()) ON CONFLICT (runner_name) DO NOTHING";
const CLAIM: &str = "UPDATE platform_scheduled_runners SET interval_ms = $2::integer, last_started_at = now(), next_run_at = now() + ($2::integer::text || ' milliseconds')::interval, updated_at = now() WHERE runner_name = $1 AND next_run_at <= now()";
const COMPLETE: &str = "UPDATE platform_scheduled_runners SET last_completed_at = now(), updated_at = now() WHERE runner_name = $1";

/// $2 is how far apart two runs stay, in milliseconds. One that never started is due at once.
const BRING_FORWARD: &str = "UPDATE platform_scheduled_runners SET next_run_at = greatest(now(), last_started_at + $2::integer * interval '1 millisecond'), updated_at = now() WHERE runner_name = $1 AND next_run_at > greatest(now(), last_started_at + $2::integer * interval '1 millisecond')";
/// A run that cannot be brought forward in this time stays due when it was.
const BRINGING: Duration = Duration::from_secs(3);

/// What a job is called and how long it may take.
#[derive(Debug, Clone, Copy)]
pub struct Schedule {
    /// The incumbent's runner name. Its lease is `job:<name>`. A lane's name
    /// starts with `job:` itself (`job:<workflow>.lane-<n>`).
    pub name: &'static str,
    /// The context whose tables it reads and whose streams it appends to.
    pub target: &'static str,
    pub statement_seconds: NonZeroU32,
    pub idle_transaction_seconds: NonZeroU32,
    pub pass_timeout: Duration,
}

impl Schedule {
    pub fn valid(&self) -> bool {
        let name = |text: &str| {
            !text.is_empty()
                && text
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
        };
        name(self.name.strip_prefix("job:").unwrap_or(self.name))
            && name(self.target)
            && !self.pass_timeout.is_zero()
    }

    /// The limits a group's own transactions have, for the work it runs between
    /// them (`Projection::after_rollback`), in the time `left` of its pass. It is
    /// never claimed as a job.
    pub(super) fn of_group(replay: &Replay, left: Duration) -> Self {
        let seconds = u32::try_from(left.as_secs()).unwrap_or(u32::MAX);
        let left = NonZeroU32::new(seconds).unwrap_or(NonZeroU32::MIN);
        Self {
            name: replay.projection,
            target: replay.target,
            statement_seconds: replay.statement_seconds.min(left),
            idle_transaction_seconds: replay.idle_transaction_seconds,
            pass_timeout: replay.pass_timeout,
        }
    }

    pub fn lease(&self) -> String {
        format!("job:{}", self.name)
    }

    /// Whether it is a lane's, whose passes may leave a claim for the next one
    /// (`lane::worker_stopping`).
    pub fn is_lane(&self) -> bool {
        self.name.starts_with("job:")
    }

    fn begin_sql(&self) -> String {
        format!(
            "BEGIN; SET LOCAL statement_timeout='{}s'; SET LOCAL idle_in_transaction_session_timeout='{}s'",
            self.statement_seconds, self.idle_transaction_seconds
        )
    }
}

/// A job supplies its due items and what it does with one. It never owns a
/// transaction or a session.
///
/// Its handler has no source session, applied fact or cursor, so the methods
/// that need one refuse. It may append to the target context.
pub trait Job {
    const SCHEDULE: Schedule;
    type Item;
    /// The items due now, in the order they run.
    fn due(
        &self,
        handler: &mut Handler<'_>,
    ) -> impl Future<Output = Result<Vec<Self::Item>, Error>>;
    /// Whether the item changed anything. An item that is no longer due by the
    /// time it runs changes nothing.
    fn run(
        &self,
        handler: &mut Handler<'_>,
        item: &Self::Item,
    ) -> impl Future<Output = Result<bool, Error>>;
    /// Runs in a transaction of its own when the pass's time ends it with items
    /// left, after `last`. A job that keeps its place in a list saves it here,
    /// or a list too long for one pass would never be served past the same item.
    fn cut_short(
        &self,
        _handler: &mut Handler<'_>,
        _last: &Self::Item,
    ) -> impl Future<Output = Result<(), Error>> {
        async { Ok(()) }
    }
}

/// What a job's command decided from one stream of `length` events, which
/// `Handler::target_stream` has checked run from version 1 without a gap.
pub struct Write {
    pub stream: String,
    pub length: usize,
    pub events: Vec<(&'static str, Value)>,
}

impl Handler<'_> {
    /// Appends what a job decided, together, as the worker's `SYSTEM_CONTEXT`.
    /// A stream it decided nothing for is not written. Whether any was.
    pub async fn append_as_system(&mut self, writes: Vec<Write>) -> Result<bool, Error> {
        self.append_as("usr_identity_system", "acc_identity_system", writes)
            .await
    }

    /// `append_as_system` for a job whose incumbent names a system user and
    /// account of its own, in the same tenant.
    pub async fn append_as(
        &mut self,
        user: &str,
        account: &str,
        writes: Vec<Write>,
    ) -> Result<bool, Error> {
        let context = Context {
            audit: Audit {
                performed_by_user_id: user.into(),
                for_account_id: account.into(),
                tenant_id: "tnt_identity".into(),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        self.append_for(&context, writes).await
    }

    /// `append_as_system` for work that someone asked for, in the context they asked in.
    pub async fn append_for(
        &mut self,
        context: &Context,
        writes: Vec<Write>,
    ) -> Result<bool, Error> {
        let mut decided = Vec::new();
        for write in writes {
            let loaded = i64::try_from(write.length).map_err(|_| Error::State)?;
            let events: Vec<_> = write
                .events
                .into_iter()
                .map(|(kind, payload)| Decided { kind, payload })
                .collect();
            if !events.is_empty() {
                decided.push((write.stream, loaded, events));
            }
        }
        if decided.is_empty() {
            return Ok(false);
        }
        let writes: Vec<_> = decided
            .iter()
            .map(|(stream, loaded, events)| Append {
                stream,
                loaded: *loaded,
                events,
            })
            .collect();
        self.append_all(context, &writes).await?;
        Ok(true)
    }
}

/// Takes the scheduled runner's row for one interval, if it is due, and
/// creates it when there is none.
pub(super) async fn claim(control: &Client, name: &str, interval_ms: i32) -> Result<bool, Error> {
    control
        .execute(ENROL, &[&name, &interval_ms])
        .await
        .map_err(|_| Error::Lease)?;
    let claimed = control
        .execute(CLAIM, &[&name, &interval_ms])
        .await
        .map_err(|_| Error::Lease)?;
    Ok(claimed != 0)
}

/// Records that the claimed run finished.
pub(super) async fn complete(control: &Client, name: &str) -> Result<(), Error> {
    control
        .execute(COMPLETE, &[&name])
        .await
        .map(|_| ())
        .map_err(|_| Error::Lease)
}

/// Makes the scheduled runner `name`, in either runtime, due at once, or as soon as
/// `apart` has passed since it last started. A run that is due earlier stays so. For a
/// pass that has left that job something to do, once it has ended: this opens a control
/// session of its own. Whether the next run moved.
pub async fn bring_forward(
    control: Endpoint<'_>,
    name: &str,
    apart: Duration,
) -> Result<bool, Error> {
    let apart = i32::try_from(apart.as_millis()).map_err(|_| Error::State)?;
    let work = async {
        let control = Session::open(control).await?;
        let client = control.db.client();
        let moved = client.execute(BRING_FORWARD, &[&name, &apart]).await;
        moved.map_err(|_| Error::Lease)
    };
    let moved = tokio::time::timeout(BRINGING, work).await;
    Ok(moved.map_err(|_| Error::Lease)?? != 0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobPass {
    /// Another worker holds the job's lease.
    Contended,
    /// The interval since the last claim has not passed.
    NotDue,
    Ran {
        due: u64,
        /// Below `due` when the pass had used half its time: the rest are
        /// still due at the next interval.
        ran: u64,
        /// How many of those changed something.
        acted: u64,
    },
}

/// One pass of a job, claimed at most once in `interval_ms`.
///
/// Each item commits on its own, so those before a failed one stand. The first
/// failure ends the pass with its error and leaves the pass unrecorded as
/// completed, as the incumbent's throw does; the items still due run at the
/// next interval. The result is returned only once the last transaction's end
/// and the lease's release are confirmed.
///
/// An append that meets an open reservation on its owner keys is
/// `Error::Unsettled` and is not settled here, so a job that writes listings
/// or stock needs that added first, or `Steps::on_settling`.
pub async fn run_job_fenced<J: Job>(
    job: &J,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    let schedule = J::SCHEDULE;
    if !schedule.valid() || interval_ms < 1 || target.role == control.role {
        return Err(Error::Identity);
    }
    let session = Session::open(target).await?;
    let control = Session::open(control).await?;
    let pass = held(
        &schedule.lease(),
        schedule.pass_timeout,
        control,
        owner,
        async move |control, active, _, _| {
            let target = Transactions::new(&schedule, session.db.client(), schedule.target, active);
            let work = claimed(job, &schedule, interval_ms, control.db.client(), &target);
            match tokio::time::timeout(schedule.pass_timeout, work).await {
                Ok(result) if result != Err(Error::Drain) => WorkerLeaseWork::Drained(result),
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    )
    .await?;
    Ok(pass.unwrap_or(JobPass::Contended))
}

async fn claimed<J: Job>(
    job: &J,
    schedule: &Schedule,
    interval_ms: i32,
    control: &Client,
    target: &Transactions<'_>,
) -> Result<JobPass, Error> {
    let started = Instant::now();
    if !claim(control, schedule.name, interval_ms).await? {
        return Ok(JobPass::NotDue);
    }
    let items = target
        .run(async |handler: &mut Handler<'_>| job.due(handler).await)
        .await?;
    let (mut ran, mut acted) = (0, 0);
    let mut last = None;
    for item in &items {
        if started.elapsed() >= schedule.pass_timeout / 2 {
            if let Some(last) = last {
                target
                    .run(async |handler: &mut Handler<'_>| job.cut_short(handler, last).await)
                    .await?;
            }
            break;
        }
        let changed = target
            .run(async |handler: &mut Handler<'_>| job.run(handler, item).await)
            .await?;
        last = Some(item);
        ran += 1;
        acted += u64::from(changed);
    }
    complete(control, schedule.name).await?;
    Ok(JobPass::Ran {
        due: items.len() as u64,
        ran,
        acted,
    })
}

/// The transactions of a job's pass on one context's session.
pub(super) struct Transactions<'a> {
    client: &'a Client,
    begin: String,
    target: &'static str,
    active: &'a dyn Fn() -> bool,
}

impl<'a> Transactions<'a> {
    pub(super) fn new(
        schedule: &Schedule,
        client: &'a Client,
        target: &'static str,
        active: &'a dyn Fn() -> bool,
    ) -> Self {
        Self {
            client,
            begin: schedule.begin_sql(),
            target,
            active,
        }
    }

    /// One transaction, committed only when its work succeeds under the lease.
    /// `Error::Drain` means its end is not confirmed, and `Error::Database` can be
    /// a statement that failed without the work saying so.
    pub(super) async fn run<T>(
        &self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.run_keeping(&mut Vec::new(), work).await
    }

    /// `run` that leaves in `unsettled` the owner keys an `Error::Unsettled`
    /// waits on.
    pub(super) async fn run_keeping<T>(
        &self,
        unsettled: &mut Vec<String>,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        if !(self.active)() {
            return Err(Error::Lease);
        }
        let begun = self.client.batch_execute(&self.begin).await;
        begun.map_err(|_| Error::Drain)?;
        let mut handler = Handler::for_job(self.client, self.active, self.target);
        let mut result = work(&mut handler).await;
        if let (Ok(_), Err(lost)) = (&result, handler.guard()) {
            result = Err(lost);
        }
        *unsettled = handler.take_unsettled();
        end(self.client, result).await
    }
}

/// Commits a transaction whose work succeeded and rolls back one whose work failed.
/// `Error::Drain` means that its end is not confirmed.
pub(super) async fn end<T>(client: &Client, work: Result<T, Error>) -> Result<T, Error> {
    if work.is_ok() {
        commit(client).await?;
    } else {
        rollback(client).await?;
    }
    work
}

/// Commits the open transaction. PostgreSQL answers a COMMIT after a statement that
/// failed by rolling back, which is no error to the client. It refuses any other
/// statement then, so one goes ahead of the COMMIT, in the same message.
pub(super) async fn commit(client: &Client) -> Result<(), Error> {
    match client.batch_execute("SELECT 1; COMMIT").await {
        Ok(()) => Ok(()),
        Err(error) if error.code() == Some(&SqlState::IN_FAILED_SQL_TRANSACTION) => {
            rollback(client).await?;
            Err(Error::Database)
        }
        Err(_) => Err(Error::Drain),
    }
}

pub(super) async fn rollback(client: &Client) -> Result<(), Error> {
    let ended = client.batch_execute("ROLLBACK").await;
    ended.map_err(|_| Error::Drain)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCHEDULE: Schedule = Schedule {
        name: "marketplace.some-sweep",
        target: "marketplace",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };

    #[test]
    fn a_schedule_is_leased_as_the_incumbent_job_and_refuses_other_names() {
        assert!(SCHEDULE.valid());
        assert_eq!(SCHEDULE.lease(), "job:marketplace.some-sweep");
        let lane = Schedule {
            name: "job:pricing.some-jobs.lane-1",
            ..SCHEDULE
        };
        assert!(lane.valid());
        assert_eq!(lane.lease(), "job:job:pricing.some-jobs.lane-1");
        assert!(lane.is_lane() && !SCHEDULE.is_lane());
        assert_eq!(
            SCHEDULE.begin_sql(),
            "BEGIN; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='8s'"
        );
        for schedule in [
            Schedule {
                name: "",
                ..SCHEDULE
            },
            Schedule {
                name: "a b",
                ..SCHEDULE
            },
            Schedule {
                name: "job:",
                ..SCHEDULE
            },
            Schedule {
                name: "job:job:a",
                ..SCHEDULE
            },
            Schedule {
                target: "a'b",
                ..SCHEDULE
            },
            Schedule {
                pass_timeout: Duration::ZERO,
                ..SCHEDULE
            },
        ] {
            assert!(!schedule.valid(), "{schedule:?}");
        }
    }
}
