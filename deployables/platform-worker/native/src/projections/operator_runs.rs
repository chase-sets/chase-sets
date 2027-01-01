//! The runners that work off what an operator asked for, under the names, the leases and the lines
//! on the status page that the TypeScript worker's have: one worker at a time is each of them.
use crate::{
    leased::{Board, Leased, Looked},
    wait_stop,
};
use chase_sets_projection_schedule::operations::{Groups, Limits, Store, Worked, work};
use std::{future::Future, pin::Pin, time::Duration};
use tokio::sync::watch;

const UNREAD: &str = "The operations could not be read.";

/// What the runners use, and how.
pub struct Runners<'a, B, S, G> {
    pub leased: Leased<'a, B>,
    pub store: &'a S,
    pub groups: &'a G,
    pub limits: Limits,
}

type Runner<'a> = Pin<Box<dyn Future<Output = ()> + 'a>>;

impl<B: Board, S: Store, G: Groups> Runners<'_, B, S, G> {
    /// Ends after `stopping`, once the operations under way have been given back. `told`: what came
    /// of each one, with the runner's name.
    pub async fn serve(
        &self,
        count: usize,
        stopping: watch::Receiver<bool>,
        told: &dyn Fn(&str, &Worked),
    ) {
        let mut runners: Vec<Runner<'_>> = (1..=count.max(1))
            .map(|at| -> Runner<'_> {
                let name = match at {
                    1 => "projection-operations".to_owned(),
                    _ => format!("projection-operations-{at}"),
                };
                let stopping = stopping.clone();
                Box::pin(async move {
                    let look = async |_: &dyn Fn() -> bool| self.look(&name, &stopping, told).await;
                    self.leased.serve(&name, stopping.clone(), look).await;
                })
            })
            .collect();
        while !runners.is_empty() {
            crate::schedule::one_ends(&mut runners).await;
        }
    }

    async fn look(
        &self,
        name: &str,
        stopping: &watch::Receiver<bool>,
        told: &dyn Fn(&str, &Worked),
    ) -> Looked {
        let stop = wait_stop(stopping.clone());
        // The operation has a claim of its own, which decides if the runner's lease is lost meanwhile.
        let worked = work(self.store, self.groups, &self.limits, stop).await;
        let worked = worked.map_err(|_| UNREAD.to_owned())?;
        if worked != Worked::Nothing {
            told(name, &worked);
        }
        match worked {
            Worked::Nothing => Ok((0, self.leased.pace.poll)),
            Worked::Succeeded | Worked::Cancelled => Ok((1, Duration::ZERO)),
            Worked::Failed { words, .. } => Err(words),
        }
    }
}

#[cfg(test)]
#[path = "operator_runs_tests.rs"]
pub(crate) mod tests;
