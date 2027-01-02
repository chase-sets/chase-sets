//! What an operator asked for of the projections: to rebuild a group or all of a context, or to
//! try a blocked stream again. One is worked off at a time, under a claim that is renewed
//! meanwhile. The rules are those of `createProjectionOperationWorkerRunner` in
//! `infrastructure/platform-runtime/worker.ts`.
use crate::Failure;
use serde_json::{Value, json};
use std::future::Future;
use std::pin::pin;
use std::time::Duration;
use tokio::time::{Instant, sleep, sleep_until};

/// How long everything may take, and how often it is tried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// How long a claim holds unless it is renewed.
    pub claim: Duration,
    pub renew: Duration,
    /// For the retry of a stream.
    pub retry: Duration,
    pub rebuild: Duration,
    pub attempts: i32,
    /// Before the second attempt; it doubles with each one, up to the longest.
    pub first_wait: Duration,
    pub longest_wait: Duration,
    /// How long a group that somebody else has is asked for again before the work has begun. A call
    /// that waits for its turn is not cut off by it, only by the time the operation has.
    pub patience: Duration,
}

/// Between two calls for a group that somebody else has, or whose work goes on.
const CALL_AGAIN: Duration = Duration::from_millis(500);
/// Between two looks at whether the operator still wants it.
const LOOK_FOR_CANCEL: Duration = Duration::from_secs(5);

/// One claimed operation.
#[derive(Debug, Clone, PartialEq)]
pub struct Operation {
    pub id: String,
    pub kind: String,
    pub context: String,
    pub projection: Option<String>,
    /// The checkpoint whose stream is blocked.
    pub key: Option<String>,
    pub stream: Option<String>,
    pub token: i64,
    /// This one counted.
    pub attempt: i32,
    pub progress: Value,
}

/// How an operation is given back that did not succeed.
#[derive(Debug, Clone, PartialEq)]
pub struct Failed {
    pub error: Value,
    /// It is tried again after a wait.
    pub again: bool,
    /// This attempt does not count, and there is no wait.
    pub refund: bool,
}

/// The rows of the operations. Each write tells those who follow the operation of it, in the
/// same transaction, and says false when the claim is no longer this one's.
#[allow(async_fn_in_trait)]
pub trait Store {
    /// The oldest that is due, or one whose claim ran out. Those that have used up their
    /// attempts are ended first.
    async fn claim(&self) -> Result<Option<Operation>, Failure>;
    async fn keep(&self, operation: &Operation, progress: &Value) -> Result<bool, Failure>;
    /// Ends it as succeeded, or as cancelled if somebody asked for that.
    async fn end(&self, operation: &Operation, result: &Value) -> Result<bool, Failure>;
    async fn fail(&self, operation: &Operation, failed: &Failed) -> Result<bool, Failure>;
    async fn state(&self, id: &str) -> Result<Option<String>, Failure>;
}

/// What a call to the host came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Called {
    Done,
    /// The work has begun and goes on with the next call.
    Begun,
    /// Somebody else has the group; nothing was begun by this call.
    Held,
    Failed {
        words: String,
        /// The failure says nothing of the group, as of a database that did not answer.
        passing: bool,
    },
}

/// The groups of this host, by index. A call is dropped when the worker stops, the claim is lost
/// or the time is over. What it has begun in a database must then end or be undone by itself: the host
/// may still be at it, and nobody here keeps others from the group any more.
#[allow(async_fn_in_trait)]
pub trait Groups {
    fn named(&self, context: &str, projection: &str) -> Option<usize>;
    /// In the order in which they are rebuilt.
    fn of(&self, context: &str) -> Vec<usize>;
    fn reading(&self, checkpoint: &str) -> Option<usize>;
    /// The name of the lease that keeps others from the group.
    fn lease(&self, group: usize) -> String;
    /// `begun`: an earlier call has reset it, and this one goes on.
    async fn rebuild(&self, group: usize, begun: bool) -> Called;
    async fn retry(&self, group: usize, checkpoint: &str, stream: &str) -> Called;
}

/// What came of one look for work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Worked {
    Nothing,
    Succeeded,
    Cancelled,
    Failed {
        words: String,
        /// It waits for another attempt.
        queued: bool,
    },
}

/// Why an operation did not succeed.
struct Ended {
    words: String,
    passing: bool,
}

impl Ended {
    fn passing(words: String) -> Self {
        Self {
            words,
            passing: true,
        }
    }

    fn for_good(words: String) -> Self {
        Self {
            words,
            passing: false,
        }
    }

    /// A database that did not answer, or that ended the statement, may do better later.
    fn unread(failure: &Failure) -> Self {
        Self::passing(format!(
            "The control database did not answer: {}.",
            failure.cause.word()
        ))
    }
}

/// Works off one operation, if one is due. `stop`: the worker is stopping, and gives back what it
/// has not finished.
pub async fn work<S: Store, G: Groups>(
    store: &S,
    groups: &G,
    limits: &Limits,
    stop: impl Future<Output = ()>,
) -> Result<Worked, Failure> {
    let Some(operation) = store.claim().await? else {
        return Ok(Worked::Nothing);
    };
    let claimed = Claimed {
        store,
        groups,
        limits,
        operation: &operation,
    };
    let mut stopping = false;
    let ended = {
        let mut stop = pin!(stop);
        tokio::select! {
            biased;
            () = &mut stop => {
                stopping = true;
                Err(Ended::passing(claimed.stopped()))
            }
            done = claimed.kept() => done,
        }
    };
    let ended = match ended {
        Ok(()) => match store
            .end(&operation, &json!({ "state": "completed" }))
            .await
        {
            Ok(true) => return Ok(Worked::Succeeded),
            Ok(false) => claimed.lost(),
            Err(failure) => Ended::unread(&failure),
        },
        Err(ended) => ended,
    };
    claimed.give_back(ended, stopping).await
}

struct Claimed<'a, S, G> {
    store: &'a S,
    groups: &'a G,
    limits: &'a Limits,
    operation: &'a Operation,
}

impl<S: Store, G: Groups> Claimed<'_, S, G> {
    async fn give_back(&self, ended: Ended, stopping: bool) -> Result<Worked, Failure> {
        let state = self.store.state(&self.operation.id).await;
        if let Ok(Some(state)) = state
            && state == "cancel_requested"
        {
            let result = json!({ "state": "cancelled", "message": ended.words });
            return Ok(match self.store.end(self.operation, &result).await {
                Ok(true) => Worked::Cancelled,
                _ => Worked::Failed {
                    words: ended.words,
                    queued: false,
                },
            });
        }
        let again = stopping || (ended.passing && self.operation.attempt < self.limits.attempts);
        let failed = Failed {
            error: json!({ "message": ended.words }),
            again,
            refund: stopping,
        };
        // A claim that was lost meanwhile runs out, and the attempt has been counted.
        let recorded = self.store.fail(self.operation, &failed).await;
        Ok(Worked::Failed {
            words: ended.words,
            queued: again && recorded == Ok(true),
        })
    }

    fn lost(&self) -> Ended {
        Ended::passing(format!(
            "Projection operation '{}' claim was lost before the status update completed.",
            self.operation.id
        ))
    }

    fn stopped(&self) -> String {
        match self.operation.kind.as_str() {
            "retry-blocked-stream" => "Native projection stream retry stopped.".into(),
            _ => "Native projection group rebuild stopped.".into(),
        }
    }

    fn is_rebuild(&self) -> bool {
        ["rebuild-projection-group", "rebuild-context"].contains(&self.operation.kind.as_str())
    }

    /// Does the work while the claim is renewed, for as long as it may take.
    async fn kept(&self) -> Result<(), Ended> {
        let mut progress = self.operation.progress.clone();
        progress["state"] = "running".into();
        let sent = Instant::now();
        match self.store.keep(self.operation, &progress).await {
            Ok(true) => {}
            Ok(false) => return Err(self.lost()),
            Err(failure) => return Err(Ended::unread(&failure)),
        }
        let limit = match self.is_rebuild() {
            true => self.limits.rebuild,
            false => self.limits.retry,
        };
        tokio::select! {
            biased;
            () = self.renewed(&progress, sent) => Err(Ended::passing(self.stopped())),
            () = sleep(limit) => Err(Ended::passing(format!(
                "Projection operation '{}' timed out after {}ms and was aborted.",
                self.operation.id,
                limit.as_millis()
            ))),
            done = self.done() => done,
        }
    }

    /// Ends once the claim is lost: refused, not answered, or not confirmed in time.
    async fn renewed(&self, progress: &Value, mut sent: Instant) {
        let (claim, limits) = (self.limits.claim, self.limits);
        let every = limits.renew.min(claim / 3).max(Duration::from_secs(1));
        loop {
            sleep_until(sent + every).await;
            let asked = Instant::now();
            let renewed = tokio::select! {
                biased;
                renewed = self.store.keep(self.operation, progress) => renewed,
                () = sleep_until(sent + claim) => return,
            };
            if renewed != Ok(true) {
                return;
            }
            sent = asked;
        }
    }

    async fn done(&self) -> Result<(), Ended> {
        let Operation { kind, context, .. } = self.operation;
        match kind.as_str() {
            "rebuild-projection-group" => {
                let name = self.field("projectionName", &self.operation.projection)?;
                let group = self.groups.named(context, name).ok_or_else(|| {
                    Ended::for_good(format!(
                        "Runtime is missing projection group '{name}' for context '{context}'."
                    ))
                })?;
                self.rebuilt(group).await
            }
            "rebuild-context" => {
                let groups = self.groups.of(context);
                if groups.is_empty() {
                    return Err(Ended::for_good(format!(
                        "Runtime is missing projection groups for context '{context}'."
                    )));
                }
                for group in groups {
                    self.rebuilt(group).await?;
                }
                Ok(())
            }
            "retry-blocked-stream" => {
                let key = self.field("projectionKey", &self.operation.key)?;
                let stream = self.field("streamId", &self.operation.stream)?;
                let group = self.groups.reading(key).ok_or_else(|| {
                    Ended::for_good(format!("Runtime is missing subscription runner '{key}'."))
                })?;
                self.until_done(group, async |_| self.groups.retry(group, key, stream).await)
                    .await
            }
            _ => Err(Ended::for_good(format!(
                "Projection operation kind '{kind}' is not implemented."
            ))),
        }
    }

    /// An empty one is missing too.
    fn field<'f>(&self, name: &str, value: &'f Option<String>) -> Result<&'f str, Ended> {
        let value = value.as_deref().filter(|value| !value.is_empty());
        value.ok_or_else(|| {
            Ended::for_good(format!(
                "Projection operation '{}' is missing '{name}'.",
                self.operation.id
            ))
        })
    }

    async fn rebuilt(&self, group: usize) -> Result<(), Ended> {
        self.until_done(group, async |begun| self.groups.rebuild(group, begun).await)
            .await
    }

    /// Calls until the work is done. Somebody else may have the group: before the work has begun
    /// that is waited for only so long, and the operation goes back to its queue. Once it has,
    /// others may finish it, so the wait ends with the time the operation has.
    async fn until_done(
        &self,
        group: usize,
        call: impl AsyncFn(bool) -> Called,
    ) -> Result<(), Ended> {
        let deadline = Instant::now() + self.limits.patience;
        let mut looked: Option<Instant> = None;
        let mut begun = false;
        loop {
            if looked.is_none_or(|at| at.elapsed() >= LOOK_FOR_CANCEL) {
                looked = Some(Instant::now());
                // A state that cannot be read counts as not cancelled.
                let state = self.store.state(&self.operation.id).await;
                if let Ok(Some(state)) = state
                    && ["cancel_requested", "cancelled"].contains(&state.as_str())
                {
                    return Err(Ended::for_good(format!(
                        "Projection operation '{}' was cancelled.",
                        self.operation.id
                    )));
                }
            }
            match call(begun).await {
                Called::Done => return Ok(()),
                Called::Begun => begun = true,
                Called::Held => {}
                Called::Failed { words, passing } => return Err(Ended { words, passing }),
            }
            if !begun && Instant::now() >= deadline {
                return Err(Ended::passing(format!(
                    "Projection runner lease '{}' is already active.",
                    self.groups.lease(group)
                )));
            }
            sleep(CALL_AGAIN).await;
        }
    }
}

#[cfg(test)]
#[path = "operations_tests.rs"]
mod tests;
