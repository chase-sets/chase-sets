//! A scheduled job whose run is complete only once nothing it looks for is left.
//! It takes the job's own lease and claims its schedule row as `job` does, but
//! leaves a run it has not completed due again within a minute, so a failure, a
//! lost process or a long list never waits out the job's interval.
use super::{
    Endpoint, Error, Handler, Session,
    job::{ENROL, JobPass, Schedule, Transactions},
    lease::held,
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::{future::Future, time::Instant};
use tokio_postgres::Client;

const CLAIM: &str = "UPDATE platform_scheduled_runners SET interval_ms = $2::integer, last_started_at = now(), next_run_at = now() + least($2::integer, 60000) * interval '1 millisecond', updated_at = now() WHERE runner_name = $1 AND next_run_at <= now()";
/// The next run is due an interval after this one started, as if it had been
/// claimed for all of it.
const COMPLETE: &str = "UPDATE platform_scheduled_runners SET last_completed_at = now(), next_run_at = last_started_at + interval_ms * interval '1 millisecond', updated_at = now() WHERE runner_name = $1";

/// What one batch did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Batch {
    pub changed: u64,
    /// Whether anything the run looks for is left.
    pub remaining: bool,
}

/// A job that works through a list in batches, each in a transaction of its own.
pub trait Drain {
    const SCHEDULE: Schedule;
    /// What every batch of a pass is held to, such as the time it began.
    type Start;
    fn start(&self, handler: &mut Handler<'_>) -> impl Future<Output = Result<Self::Start, Error>>;
    fn batch(
        &self,
        handler: &mut Handler<'_>,
        start: &Self::Start,
    ) -> impl Future<Output = Result<Batch, Error>>;
}

/// One pass of a job, claimed at most once in `interval_ms` unless the last run
/// is unfinished, which may be claimed again after a minute.
///
/// Of the pass it returns, `ran` and `acted` count what its batches changed.
/// `due` is one more when something is left: the pass had used half its time, or
/// a batch changed nothing because another session holds what remains.
///
/// Batches before a failed one stand. The failure ends the pass with its error.
pub async fn run_drain_fenced<D: Drain>(
    drain: &D,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    let schedule = D::SCHEDULE;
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
            let work = claimed(drain, &schedule, interval_ms, control.db.client(), &target);
            match tokio::time::timeout(schedule.pass_timeout, work).await {
                Ok(result) if result != Err(Error::Drain) => WorkerLeaseWork::Drained(result),
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    )
    .await?;
    Ok(pass.unwrap_or(JobPass::Contended))
}

/// `job::claim`, but for a minute at most, so a run that is never recorded as
/// complete is due again then.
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

/// Records that the claimed run finished, and is next due an interval after it
/// started.
pub(super) async fn complete(control: &Client, name: &str) -> Result<(), Error> {
    control
        .execute(COMPLETE, &[&name])
        .await
        .map(|_| ())
        .map_err(|_| Error::Lease)
}

async fn claimed<D: Drain>(
    drain: &D,
    schedule: &Schedule,
    interval_ms: i32,
    control: &Client,
    target: &Transactions<'_>,
) -> Result<JobPass, Error> {
    let started = Instant::now();
    if !claim(control, schedule.name, interval_ms).await? {
        return Ok(JobPass::NotDue);
    }
    let start = target
        .run(async |handler: &mut Handler<'_>| drain.start(handler).await)
        .await?;
    let mut changed = 0;
    let remaining = loop {
        let batch = target
            .run(async |handler: &mut Handler<'_>| drain.batch(handler, &start).await)
            .await?;
        changed += batch.changed;
        let stop = batch.changed == 0 || started.elapsed() >= schedule.pass_timeout / 2;
        if !batch.remaining || stop {
            break batch.remaining;
        }
    };
    if !remaining {
        complete(control, schedule.name).await?;
    }
    Ok(JobPass::Ran {
        due: changed + u64::from(remaining),
        ran: changed,
        acted: changed,
    })
}
