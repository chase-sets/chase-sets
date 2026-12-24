//! A scheduled job whose items each move through several contexts' databases, as
//! `pricing.evaluated-decision-recovery` does. An item takes as many transactions
//! as its handoffs need, each committed on its own, so another worker can go on
//! from any of them. An item that fails does not end the pass, nor keep it from
//! being recorded as completed: the incumbent reports the item and goes on.
use super::{
    Endpoint, Error, Handler, Session, contexts,
    job::{JobPass, Schedule, Transactions, claim, complete},
    lease::held,
    sweeps::{Done, Failed},
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::{future::Future, time::Instant};
use tokio_postgres::Client;

/// A job supplies its due items, by id, and what it does with one.
pub trait Handoffs {
    const SCHEDULE: Schedule;
    /// What a pass calls an item that failed, before the item's id.
    const ITEM: &'static str;
    /// The items due now, in the order they run, read in the target context.
    fn due(&self, handler: &mut Handler<'_>) -> impl Future<Output = Result<Vec<String>, Error>>;
    /// Whether the item reached its end in this pass.
    fn run(&self, stores: &mut Stores<'_>, id: &str) -> impl Future<Output = Result<bool, Error>>;
    /// Runs in the target context when the pass's time ends it with items left,
    /// after `last`: a job that keeps its place in a list saves it here.
    fn cut_short(
        &self,
        handler: &mut Handler<'_>,
        last: &str,
    ) -> impl Future<Output = Result<(), Error>>;
}

/// The databases an item's handoffs work on: the job's target, and one further
/// context at a time, whose session is dropped before the next one opens.
pub struct Stores<'a> {
    schedule: &'a Schedule,
    target: &'a Client,
    active: &'a dyn Fn() -> bool,
    further: Option<(&'static str, Session)>,
}

impl Stores<'_> {
    /// One transaction on `context`, committed only when its work succeeds under
    /// the lease. The host must have named every context but the target.
    pub async fn run<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        let client = if context == self.schedule.target {
            self.target
        } else {
            if self
                .further
                .as_ref()
                .is_none_or(|(open, held)| *open != context || held.db.client().is_closed())
            {
                self.further = None;
                self.further = Some((context, contexts::open(context).await?));
            }
            let (_, session) = self.further.as_ref().ok_or(Error::Session)?;
            session.db.client()
        };
        Transactions::new(self.schedule, client, context, self.active)
            .run(work)
            .await
    }
}

/// How a pass names an item that failed. An id the worker's log would not take is
/// left out.
fn named(kind: &str, id: &str) -> String {
    let plain = (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    format!("{kind}.{}", if plain { id } else { "unnamed" })
}

/// One pass of a job, claimed at most once in `interval_ms`. Of the pass it
/// returns, `ran` counts the items that did not fail and `acted` those of them that
/// reached their end.
///
/// A lost lease or a transaction whose end is not confirmed ends the pass. No item
/// starts once it has used half its time.
pub async fn run_handoffs_fenced<J: Handoffs>(
    job: &J,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = J::SCHEDULE;
    if !schedule.valid() || interval_ms < 1 || target.role == control.role {
        return Err(Error::Identity);
    }
    let session = Session::open(target).await?;
    let pass = held(
        &schedule.lease(),
        schedule.pass_timeout,
        Session::open(control).await?,
        owner,
        async move |control, active, _, _| {
            let stores = Stores {
                schedule: &schedule,
                target: session.db.client(),
                active,
                further: None,
            };
            let work = claimed(job, interval_ms, control.db.client(), stores);
            match tokio::time::timeout(schedule.pass_timeout, work).await {
                Ok(result) if result != Err(Error::Drain) => WorkerLeaseWork::Drained(result),
                _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
            }
        },
    )
    .await?;
    Ok(pass.unwrap_or(JobPass::Contended.into()))
}

async fn claimed<J: Handoffs>(
    job: &J,
    interval_ms: i32,
    control: &Client,
    mut stores: Stores<'_>,
) -> Result<Done, Error> {
    let started = Instant::now();
    let Schedule {
        name,
        target,
        pass_timeout,
        ..
    } = J::SCHEDULE;
    if !claim(control, name, interval_ms).await? {
        return Ok(JobPass::NotDue.into());
    }
    let items = stores
        .run(target, async |handler: &mut Handler<'_>| {
            job.due(handler).await
        })
        .await?;
    let (mut ran, mut acted) = (0, 0);
    let mut failed = Vec::new();
    let mut last = None;
    for id in &items {
        if started.elapsed() >= pass_timeout / 2 {
            if let Some(last) = last {
                stores
                    .run(target, async |handler: &mut Handler<'_>| {
                        job.cut_short(handler, last).await
                    })
                    .await?;
            }
            break;
        }
        match job.run(&mut stores, id).await {
            Ok(done) => {
                ran += 1;
                acted += u64::from(done);
            }
            Err(end @ (Error::Drain | Error::Lease)) => return Err(end),
            Err(_) => failed.push(Failed {
                item: named(J::ITEM, id),
                code: None,
            }),
        }
        last = Some(id.as_str());
    }
    complete(control, name).await?;
    Ok(Done {
        pass: JobPass::Ran {
            due: items.len() as u64,
            ran,
            acted,
        },
        failed,
        amounts: Vec::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_item_is_named_by_an_id_the_worker_can_log() {
        let digest = "0a".repeat(32);
        assert_eq!(named("decision", &digest), format!("decision.{digest}"));
        for id in ["", "A", "a b", "a.b", &"a".repeat(65)] {
            assert_eq!(named("decision", id), "decision.unnamed");
        }
    }
}
