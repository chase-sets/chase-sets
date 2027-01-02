//! What a host with a schedule puts before each pass, recovery step, retry and job,
//! whoever asked for it: the databases it uses answer, and no other worker's host works
//! at the same time. A host without a schedule only keeps the time limit; its worker
//! admits it.
use crate::{
    Line, PASS_LIMIT,
    reach::{Database, Reach},
    telemetry,
};
use chase_sets_projection_runner::postgres::Error;
use chase_sets_projection_schedule::{
    admission::{Admission, Admitted, Leases},
    wire,
};
use std::{
    cell::{Cell, RefCell},
    future::Future,
    time::Duration,
};
use tokio::{
    sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel},
    time::{Instant, timeout},
};

/// Finding which database refused, after a pass that could not open its sessions.
const CHECK_LIMIT: Duration = Duration::from_secs(10);

pub struct Guard<'a, L: Leases, D> {
    pub admission: Admission<'a, L>,
    /// Those of the jobs that run beside the host's other work, for what the host's own
    /// schedule asks for. Where the worker asks for such a job, it has taken them.
    pub long: Admission<'a, L>,
    pub deliveries: Admission<'a, L>,
    /// One for each lane that promotes sets (`jobs::PROMOTIONS`).
    pub promotions: [Admission<'a, L>; 2],
    pub reach: Reach<D>,
    pub told: Told,
}

/// The lines for the worker whose schedule runs; without one they are dropped.
#[derive(Default)]
pub struct Told(RefCell<Option<UnboundedSender<String>>>);

impl Told {
    pub fn line(&self, line: String) {
        if let Some(open) = self.0.borrow().as_ref() {
            // One that stopped listening has ended its schedule.
            let _ = open.send(line);
        }
    }

    pub fn open(&self) -> UnboundedReceiver<String> {
        let (sender, receiver) = unbounded_channel();
        self.0.replace(Some(sender));
        receiver
    }

    /// Ends what `open` returned, once its lines are read.
    pub fn close(&self) {
        self.0.take();
    }
}

/// One service of the host and what stands before its work.
pub struct Guarded<'g, 'a, L: Leases, D> {
    pub guard: Option<&'g Guard<'a, L, D>>,
    /// Its group, whose passes are told. A job has none: the worker times that itself.
    pub group: Option<&'static str>,
    /// What it is called in the admission's line, for a group its name.
    pub asker: String,
    /// Every context it opens a session on.
    pub uses: Vec<&'static str>,
}

/// What lets a service work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admits {
    /// Its turn among the host's groups and shorter jobs.
    Turns,
    /// One at a time beside those: a job that is long or waits on a server outside our databases.
    Long,
    /// One at a time beside both: a job that delivers what somebody waits for.
    Deliveries,
    /// Beside everything else, the other lane that promotes sets too: that lane by its place.
    Promotion(usize),
    /// The worker, which holds the second or third for it.
    Worker,
}

impl<L: Leases, D: Database> Guarded<'_, '_, L, D> {
    /// One pass, which is told to the worker with the time it took once admitted.
    pub async fn pass<T: Line>(
        &self,
        work: impl Future<Output = Result<Option<T>, Error>>,
    ) -> Result<Option<T>, Error> {
        self.run(Admits::Turns, work, |guard, done, took| {
            let Some(group) = self.group else { return };
            let (outcome, processed) = match done {
                Ok(Some(done)) => ("applied", done.processed()),
                Ok(None) => ("contended", 0),
                Err(_) => ("failed", 0),
            };
            let ms = u64::try_from(took.as_millis()).unwrap_or(u64::MAX);
            guard.told.line(wire::ran(group, outcome, ms, processed));
        })
        .await
    }

    /// One leased step other than a pass.
    pub async fn step<T>(
        &self,
        work: impl Future<Output = Result<Option<T>, Error>>,
    ) -> Result<Option<T>, Error> {
        self.run(Admits::Turns, work, |_, _, _| {}).await
    }

    /// One pass of a job, which nobody is told of here.
    pub async fn job<T>(
        &self,
        admits: Admits,
        work: impl Future<Output = Result<Option<T>, Error>>,
    ) -> Result<Option<T>, Error> {
        self.run(admits, work, |_, _, _| {}).await
    }

    async fn run<T>(
        &self,
        admits: Admits,
        work: impl Future<Output = Result<Option<T>, Error>>,
        ended: impl FnOnce(&Guard<'_, L, D>, &Result<Option<T>, Error>, Duration),
    ) -> Result<Option<T>, Error> {
        let began = Instant::now();
        let stopped = Cell::new(false);
        let done = self.admitted(admits, work, ended, &stopped).await;
        match &done {
            // The host stops before its turn came: nothing of it was cut off.
            Err(_) if stopped.get() => {}
            Err(error) => telemetry::unfinished(&self.asker, error, began.elapsed()),
            Ok(_) => {}
        }
        done
    }

    /// Ok(None), as for work another worker has, when a database it uses refuses: that
    /// is no failure of this group, and it runs once the database answers. `stopped` is set
    /// when nothing ran because the host ends.
    async fn admitted<T>(
        &self,
        admits: Admits,
        work: impl Future<Output = Result<Option<T>, Error>>,
        ended: impl FnOnce(&Guard<'_, L, D>, &Result<Option<T>, Error>, Duration),
        stopped: &Cell<bool>,
    ) -> Result<Option<T>, Error> {
        let work = async { timeout(PASS_LIMIT, work).await.unwrap_or(Err(Error::Drain)) };
        let Some(guard) = self.guard else {
            return work.await;
        };
        if guard.reach.refuses(&self.uses) {
            return Ok(None);
        }
        let work = async {
            let began = Instant::now();
            let mut done = work.await;
            // What a session that does not open, or is not the one it should be, ends in.
            if let Err(error @ (Error::Session | Error::Identity | Error::Source)) = &done {
                let limit = (began + PASS_LIMIT).min(Instant::now() + CHECK_LIMIT);
                if guard.reach.check(&self.uses, limit).await {
                    telemetry::refused(&self.asker, error);
                    done = Ok(None);
                }
            }
            ended(guard, &done, began.elapsed());
            done
        };
        let admission = match admits {
            Admits::Turns => &guard.admission,
            Admits::Long => &guard.long,
            Admits::Deliveries => &guard.deliveries,
            Admits::Promotion(lane) => &guard.promotions[lane],
            Admits::Worker => return work.await,
        };
        match admission.pass(&self.asker, work).await {
            Admitted::Ran(done) => done,
            Admitted::Elsewhere => Ok(None),
            // Nothing ran: a failure like any other.
            Admitted::Unread => Err(Error::Session),
            Admitted::Stopped => {
                stopped.set(true);
                Err(Error::Session)
            }
        }
    }
}

#[cfg(test)]
#[path = "guard_tests.rs"]
mod tests;
