//! A scheduled job whose work calls something outside the database between its
//! transactions, as a dispatcher does that claims a message, sends it and then
//! records what came of it. No transaction is open during such a call.
use super::{
    Endpoint, Error, Handler, Session, contexts,
    job::{JobPass, Schedule, Transactions, claim, complete},
    lease::held,
    sweeps::Done,
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::time::{Duration, Instant};
use tokio_postgres::Client;

/// Never sooner than another worker's claim has made it due since.
const AGAIN: &str = "UPDATE platform_scheduled_runners SET next_run_at = greatest(next_run_at, now() + $2::bigint * interval '1 millisecond'), updated_at = now() WHERE runner_name = $1";

/// The transactions of one pass, on the job's own context and on the others it
/// names.
pub struct Steps<'a> {
    schedule: &'a Schedule,
    target: Session,
    /// Opened when first used and kept for the rest of the pass.
    further: Vec<(&'static str, Session)>,
    active: &'a dyn Fn() -> bool,
    started: Instant,
    again: Option<Duration>,
}

impl Steps<'_> {
    /// Leaves this run unrecorded as completed, and the job due again no sooner than
    /// in `wait`, for any worker. For work that a failure outside the database ended:
    /// it says why in its `Done`, which an error cannot, and a job that runs every
    /// second does not ask again every second.
    pub fn again_in(&mut self, wait: Duration) {
        self.again = Some(self.again.map_or(wait, |other| other.max(wait)));
    }

    /// How long the pass has run.
    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// Whether this worker still holds the job's lease.
    pub fn active(&self) -> bool {
        (self.active)()
    }

    /// One transaction on `context`, committed only when its work succeeds under
    /// the lease.
    ///
    /// On the job's own context `Error::Drain` means its end is not confirmed,
    /// and the pass must end with it. On another context that is
    /// `Error::Database` instead and the session is not used again, so work there
    /// must be safe to repeat.
    pub async fn on<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.run(context, self.active, work).await
    }

    /// `on`, whether or not the lease is still held: what a call already did must
    /// be recorded, or it is done again. Its statements must hold their own
    /// against another worker's.
    pub async fn settle<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.run(context, &|| true, work).await
    }

    async fn run<T>(
        &mut self,
        context: &'static str,
        active: &dyn Fn() -> bool,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let schedule = self.schedule;
        if context == schedule.target {
            return Transactions::new(schedule, self.target.db.client(), context, active)
                .run(work)
                .await;
        }
        let at = match self.further.iter().position(|(name, _)| *name == context) {
            Some(at) => at,
            None => {
                self.further.push((context, contexts::open(context).await?));
                self.further.len() - 1
            }
        };
        let client = self.further[at].1.db.client();
        let result = Transactions::new(schedule, client, context, active)
            .run(work)
            .await;
        if result.as_ref().err() == Some(&Error::Drain) {
            self.further.swap_remove(at);
            return Err(Error::Database);
        }
        result
    }
}

async fn put_off(control: &Client, name: &str, wait: Duration) -> Result<(), Error> {
    let wait = i64::try_from(wait.as_millis()).map_err(|_| Error::State)?;
    control
        .execute(AGAIN, &[&name, &wait])
        .await
        .map(drop)
        .map_err(|_| Error::Lease)
}

/// One pass of `work`, claimed at most once in `interval_ms`. The pass is
/// recorded as completed only when `work` succeeds and did not ask for another
/// (`Steps::again_in`).
///
/// `target` is the context the schedule names and `control` the control plane's;
/// the host must have named every other one. `work` must end well within the
/// schedule's pass timeout, which ends it wherever it is.
pub async fn run_steps_fenced(
    schedule: &Schedule,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    work: impl AsyncFnOnce(&mut Steps<'_>) -> Result<Done, Error>,
) -> Result<Done, Error> {
    if !schedule.valid() || interval_ms < 1 || target.role == control.role {
        return Err(Error::Identity);
    }
    let target = Session::open(target).await?;
    let pass = held(
        &schedule.lease(),
        schedule.pass_timeout,
        Session::open(control).await?,
        owner,
        async move |lease, active, _, _| {
            let control = lease.db.client();
            let pass = async {
                if !claim(control, schedule.name, interval_ms).await? {
                    return Ok(JobPass::NotDue.into());
                }
                let mut steps = Steps {
                    schedule,
                    target,
                    further: Vec::new(),
                    active,
                    started: Instant::now(),
                    again: None,
                };
                let done = work(&mut steps).await?;
                match steps.again {
                    None => complete(control, schedule.name).await?,
                    Some(wait) => put_off(control, schedule.name, wait).await?,
                }
                Ok(done)
            };
            match tokio::time::timeout(schedule.pass_timeout, pass).await {
                Ok(result) if result != Err(Error::Drain) => WorkerLeaseWork::Drained(result),
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    )
    .await?;
    Ok(pass.unwrap_or(JobPass::Contended.into()))
}
