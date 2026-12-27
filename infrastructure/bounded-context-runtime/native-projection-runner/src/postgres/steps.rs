//! A scheduled job whose work calls something outside the database between its
//! transactions, as a dispatcher does that claims a message, sends it and then
//! records what came of it. No transaction is open during such a call.
use super::{
    Endpoint, Error, Handler, Session, contexts, drain,
    job::{self, JobPass, Schedule, Transactions},
    lease::held,
    predicate,
    sweeps::{Done, Failed},
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::time::{Duration, Instant};
use tokio_postgres::Client;

/// Never sooner than another worker's claim has made it due since.
const AGAIN: &str = "UPDATE platform_scheduled_runners SET next_run_at = greatest(next_run_at, now() + $2::bigint * interval '1 millisecond'), updated_at = now() WHERE runner_name = $1";
/// `currentOpenWindow` of platform-runtime/evidence-window-registration.ts.
const EVIDENCE_WINDOW: &str = "SELECT EXISTS (SELECT FROM evidence_window WHERE state = 'open' AND expires_at > statement_timestamp())";

/// How the schedule takes a run whose work succeeded. One whose work failed is
/// never recorded as completed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Completion {
    /// It is recorded as completed.
    Record,
    /// It is not, and the job is due again when the run's claim said: for one whose
    /// incumbent goes on after a failed item and throws at the end, or that did not
    /// reach the end of its list.
    Skip,
    /// Nor is it here, and the job is due again no sooner than in this long, for any
    /// worker: for work that a failure outside the database ended, so a job that runs
    /// every second does not ask again every second.
    AgainAfter(Duration),
}

/// The transactions of one pass, on the job's own context and on the others it
/// names.
pub struct Steps<'a> {
    schedule: &'a Schedule,
    /// A job's own, for `reopen`.
    endpoint: Option<Endpoint<'a>>,
    target: &'a mut Session,
    /// A job's control plane.
    control: Option<&'a Client>,
    /// Opened when first used and kept for the rest of the pass, or in a group's pass
    /// until it opens another.
    further: Vec<(&'static str, Session)>,
    active: &'a dyn Fn() -> bool,
    started: Instant,
    completion: Completion,
}

impl<'a> Steps<'a> {
    /// Those of a group's pass, between the transactions of its facts
    /// (`Projection::after_rollback`). They have the group's lease and no
    /// schedule, so nothing here depends on how they end.
    pub(super) fn of_pass(
        schedule: &'a Schedule,
        target: &'a mut Session,
        active: &'a dyn Fn() -> bool,
        started: Instant,
    ) -> Self {
        Self {
            schedule,
            endpoint: None,
            target,
            control: None,
            further: Vec::new(),
            active,
            started,
            completion: Completion::Record,
        }
    }

    /// Asks for another end than `Completion::Record` for a run that says in its
    /// `Done` what went wrong, which an error cannot. Of several, the last in
    /// `Completion`'s order holds, and the longest wait.
    pub fn complete_as(&mut self, completion: Completion) {
        self.completion = self.completion.max(completion);
    }

    /// How long the pass has run.
    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// Whether this worker still holds the job's lease.
    pub fn active(&self) -> bool {
        (self.active)()
    }

    /// Whether an evidence window is open. While one is, the incumbent creates and
    /// cancels nothing at Stripe but in the window's own name, which no job has.
    pub async fn evidence_window_open(&self) -> Result<bool, Error> {
        let control = self.control.ok_or(Error::State)?;
        let row = control.query_one(EVIDENCE_WINDOW, &[]).await;
        row.and_then(|row| row.try_get(0))
            .map_err(|_| Error::Database)
    }

    /// One transaction on `context`, committed only when its work succeeds under
    /// the lease.
    ///
    /// On the job's own context `Error::Drain` means its end is not confirmed,
    /// and the pass must end with it, or `reopen` first. On another context that
    /// is `Error::Database` instead and the session is not used again, so work
    /// there must be safe to repeat.
    pub async fn on<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.run(context, self.active, &mut Vec::new(), work).await
    }

    /// `on` for work that writes a listing or an item's stock, which an open
    /// repricing request may have reserved. As in the incumbent's
    /// `withOwnerPredicateWrite`, the work then rolls back, each reserved key is
    /// settled with the request terminals `terminals` holds, and the work runs
    /// once more. A key still reserved after that is `Error::Unsettled`, with
    /// nothing written.
    pub async fn on_settling<T>(
        &mut self,
        context: &'static str,
        terminals: &'static str,
        work: impl AsyncFn(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.run_settling(context, Some(terminals), true, work)
            .await
    }

    /// `on_settling`, or `on` without `terminals`. Not `leased`, it runs whether or
    /// not the lease is still held, as `settle` does.
    pub(super) async fn run_settling<T>(
        &mut self,
        context: &'static str,
        terminals: Option<&'static str>,
        leased: bool,
        mut work: impl AsyncFnMut(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let active: &dyn Fn() -> bool = if leased { self.active } else { &|| true };
        let mut unsettled = Vec::new();
        let first = self.run(context, active, &mut unsettled, &mut work).await;
        let (Some(Error::Unsettled), Some(terminals)) = (first.as_ref().err(), terminals) else {
            return first;
        };
        self.settle_keys(context, terminals, active, &unsettled)
            .await?;
        self.run(context, active, &mut unsettled, &mut work).await
    }

    /// Settles the owner keys of a write that has rolled back.
    async fn settle_keys(
        &mut self,
        context: &'static str,
        terminals: &'static str,
        active: &dyn Fn() -> bool,
        keys: &[String],
    ) -> Result<(), Error> {
        for context in [context, terminals] {
            self.open(context).await?;
        }
        let mut settled = Ok(());
        if let (Some(owner), Some(requests)) = (self.client(context), self.client(terminals)) {
            for key in keys {
                settled = predicate::settle(owner, requests, active, key).await;
                if settled.is_err() {
                    break;
                }
            }
        }
        if settled != Err(Error::Drain) {
            return settled;
        }
        // Either session may have a transaction whose end is not confirmed.
        self.further
            .retain(|(name, _)| *name != context && *name != terminals);
        let own = self.schedule.target;
        Err(if context == own || terminals == own {
            Error::Drain
        } else {
            Error::Database
        })
    }

    /// `on`, whether or not the lease is still held: what a call already did must
    /// be recorded, or it is done again. Its statements must hold their own
    /// against another worker's.
    pub async fn settle<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.run(context, &|| true, &mut Vec::new(), work).await
    }

    /// Gives the job's own context a new session after `Error::Drain`, for work
    /// that must be recorded all the same. The transaction whose end was not
    /// confirmed may have been kept, or still be running for as long as the
    /// schedule lets it, so what follows must hold its own against it too. A group's
    /// pass ends instead: `Error::State`.
    pub async fn reopen(&mut self) -> Result<(), Error> {
        *self.target = Session::open(self.endpoint.ok_or(Error::State)?).await?;
        Ok(())
    }

    /// Opens a session on `context`, unless this pass already has one. A group's pass
    /// has one at a time, which is what its connections are counted by.
    async fn open(&mut self, context: &'static str) -> Result<(), Error> {
        if self.client(context).is_none() {
            if self.endpoint.is_none() {
                self.further.clear();
            }
            self.further.push((context, contexts::open(context).await?));
        }
        Ok(())
    }

    fn client(&self, context: &str) -> Option<&Client> {
        if context == self.schedule.target {
            return Some(self.target.db.client());
        }
        let found = self.further.iter().find(|(name, _)| *name == context);
        found.map(|(_, session)| session.db.client())
    }

    async fn run<T>(
        &mut self,
        context: &'static str,
        active: &dyn Fn() -> bool,
        unsettled: &mut Vec<String>,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.open(context).await?;
        let client = self.client(context).ok_or(Error::Session)?;
        let result = Transactions::new(self.schedule, client, context, active)
            .run_keeping(unsettled, work)
            .await;
        if context != self.schedule.target && result.as_ref().err() == Some(&Error::Drain) {
            self.further.retain(|(name, _)| *name != context);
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

/// Why an item of a pass was not settled.
pub enum Fault {
    /// Itself, for a reason that is short and safe to log.
    Failed(String),
    /// The pass must end.
    Ends(Error),
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error {
            Error::Lease | Error::Drain => Self::Ends(error),
            Error::Handler | Error::State => Self::Failed("record-refused".into()),
            _ => Self::Failed("record-unavailable".into()),
        }
    }
}

/// What a pass over one list of items did so far.
pub struct Tally {
    due: u64,
    ran: u64,
    acted: u64,
    failed: Vec<Failed>,
}

impl Tally {
    pub fn of(due: usize) -> Self {
        Self {
            due: due as u64,
            ran: 0,
            acted: 0,
            failed: Vec::new(),
        }
    }

    /// Counts what came of one item: whether settling it did anything, or why it was
    /// not settled. An error ends the pass.
    pub fn count(&mut self, item: &str, settled: Result<bool, Fault>) -> Result<(), Error> {
        match settled {
            Ok(acted) => {
                self.ran += 1;
                self.acted += u64::from(acted);
            }
            Err(Fault::Ends(error)) => return Err(error),
            Err(Fault::Failed(code)) => self.failed.push(Failed {
                item: item.to_owned(),
                code: Some(code),
            }),
        }
        Ok(())
    }
}

impl From<Tally> for Done {
    fn from(tally: Tally) -> Self {
        let Tally {
            due, ran, acted, ..
        } = tally;
        Self {
            pass: JobPass::Ran { due, ran, acted },
            failed: tally.failed,
            amounts: Vec::new(),
        }
    }
}

/// One pass of `work`, claimed at most once in `interval_ms`. The pass is
/// recorded as completed only when `work` succeeds and asked for no other end
/// (`Steps::complete_as`).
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
    fenced(schedule, interval_ms, false, target, control, owner, work).await
}

/// `run_steps_fenced` for a list that a pass may not reach the end of, which
/// `work` says with `Completion::Skip`. Such a run, one that failed and one that
/// was lost with its process are due again within a minute rather than after the
/// job's interval, as `drain` leaves one.
pub async fn run_steps_to_end_fenced(
    schedule: &Schedule,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    work: impl AsyncFnOnce(&mut Steps<'_>) -> Result<Done, Error>,
) -> Result<Done, Error> {
    fenced(schedule, interval_ms, true, target, control, owner, work).await
}

/// `to_end`: a run not recorded as completed is due again within a minute.
async fn fenced(
    schedule: &Schedule,
    interval_ms: i32,
    to_end: bool,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    work: impl AsyncFnOnce(&mut Steps<'_>) -> Result<Done, Error>,
) -> Result<Done, Error> {
    if !schedule.valid() || interval_ms < 1 || target.role == control.role {
        return Err(Error::Identity);
    }
    let endpoint = target;
    let mut target = Session::open(endpoint).await?;
    let pass = held(
        &schedule.lease(),
        schedule.pass_timeout,
        Session::open(control).await?,
        owner,
        async move |lease, active, _, _| {
            let control = lease.db.client();
            let pass = async {
                let claimed = if to_end {
                    drain::claim(control, schedule.name, interval_ms).await?
                } else {
                    job::claim(control, schedule.name, interval_ms).await?
                };
                if !claimed {
                    return Ok(JobPass::NotDue.into());
                }
                let mut steps = Steps {
                    schedule,
                    endpoint: Some(endpoint),
                    target: &mut target,
                    control: Some(control),
                    further: Vec::new(),
                    active,
                    started: Instant::now(),
                    completion: Completion::Record,
                };
                let done = work(&mut steps).await?;
                match steps.completion {
                    Completion::Record if to_end => drain::complete(control, schedule.name).await?,
                    Completion::Record => job::complete(control, schedule.name).await?,
                    Completion::Skip => {}
                    Completion::AgainAfter(wait) => put_off(control, schedule.name, wait).await?,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_ends_as_the_last_in_order_of_the_ends_it_asked_for() {
        let after = |seconds| Completion::AgainAfter(Duration::from_secs(seconds));
        for (first, second, kept) in [
            (Completion::Record, Completion::Record, Completion::Record),
            (Completion::Skip, Completion::Record, Completion::Skip),
            (Completion::Record, Completion::Skip, Completion::Skip),
            (after(0), Completion::Skip, after(0)),
            (after(9), after(3), after(9)),
            (after(3), after(9), after(9)),
        ] {
            assert_eq!(first.max(second), kept, "{first:?} then {second:?}");
        }
    }
}
