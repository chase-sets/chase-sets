//! What an operator asked for of the hosted groups, for a worker without Node: how
//! `chase_sets_projection_schedule::operations` has a group rebuilt or a blocked stream tried
//! again here. Each request goes to the group's own socket like a turn of the schedule, and the
//! schedule leaves the group alone meanwhile.
//!
//! The TypeScript worker sees a rebuild through by itself. Here only its first step is asked for.
//! From then on the group is one the schedule finds unfinished, so that it has its turns in line
//! with the others, and the operation waits until the rows say that it is whole. A step that fails
//! is tried again by the schedule and does not fail the operation, which ends with its time. Only a
//! blocked stream that nothing but the operator can see to ends it at once.
#![expect(dead_code, reason = "The binary without Node is not built yet.")]

use crate::schedule::{Hosted, ask};
use chase_sets_projection_schedule::{
    Cause, Failure,
    decide::{Group, Stored},
    operations::{Called, Groups},
    postgres::Databases,
    recovery::Step,
    schedule::{Gate, STEP_FAILED, STEP_OVERRAN, STEP_WAITS, StepReply, Store, UNREAD, UNSETTLED},
    wire,
};
use std::{cell::RefCell, collections::HashMap, time::Duration};
use tokio::sync::MutexGuard;

/// A rebuild is as far as it can get once it has replayed what its sources held when it began.
/// Their ends are read behind the appends under way, for at most this long.
const PATIENCE: Duration = Duration::from_secs(4);
const NOT_RESET: &str =
    "Native projection group rebuild did not reset the group; handback required.";
const BLOCKED: &str =
    "Native projection group rebuild cannot complete with blocked streams; retry them.";
const RETRY_FAILED: &str = "Native projection stream retry failed on its host.";
const RETRY_OVERRAN: &str = "Native projection stream retry ran out of time on its host.";

/// The requests of a group's socket that only an operator brings about.
#[derive(Clone, Copy)]
pub struct Verbs {
    pub rebuild: &'static str,
    pub retry: &'static str,
}

/// A hosted group as an operator's request reaches it.
pub struct Asked<'a> {
    pub hosted: &'a Hosted<'a>,
    /// As the schedule has it, so with how it resets.
    pub group: &'a Group,
    pub verbs: Verbs,
    pub gate: &'a Gate,
}

/// What is read and written of the groups around that.
pub trait Rows {
    async fn stored(&self, group: &Group) -> Result<Stored, Failure>;
    /// None while an append takes longer than `PATIENCE`.
    async fn head(&self, source: &str) -> Result<Option<i64>, Failure>;
    async fn clear_ready(&self, group: &Group) -> Result<(), Failure>;
    async fn record_ready(&self, group: &Group, member: usize, at: i64) -> Result<(), Failure>;
}

impl Rows for Databases<'_> {
    async fn stored(&self, group: &Group) -> Result<Stored, Failure> {
        Store::stored(self, group).await
    }

    async fn head(&self, source: &str) -> Result<Option<i64>, Failure> {
        Store::head(self, source, PATIENCE).await
    }

    async fn clear_ready(&self, group: &Group) -> Result<(), Failure> {
        Store::clear_ready(self, group).await
    }

    async fn record_ready(&self, group: &Group, member: usize, at: i64) -> Result<(), Failure> {
        Store::record_ready(self, group, member, at).await
    }
}

/// One group's socket, and the gate that keeps the schedule from it.
pub trait Target {
    fn group(&self) -> &Group;
    fn verbs(&self) -> Verbs;
    /// None while the schedule recovers the group.
    async fn hold(&self) -> Option<MutexGuard<'_, ()>>;
    async fn ask(&self, request: &str) -> Result<String, Cause>;
}

impl Target for Asked<'_> {
    fn group(&self) -> &Group {
        self.group
    }

    fn verbs(&self) -> Verbs {
        self.verbs
    }

    async fn hold(&self) -> Option<MutexGuard<'_, ()>> {
        self.gate.hold().await
    }

    async fn ask(&self, request: &str) -> Result<String, Cause> {
        ask(self.hosted.path(), request, self.hosted.attested()).await
    }
}

/// The groups of this host, in the order in which a whole context is rebuilt.
pub struct Requests<'a, T, R> {
    targets: Vec<T>,
    rows: &'a R,
    /// Where each group's sources ended before the first step of its rebuild.
    heads: RefCell<HashMap<usize, Vec<i64>>>,
}

impl<'a, T, R> Requests<'a, T, R> {
    pub fn new(targets: Vec<T>, rows: &'a R) -> Self {
        Self {
            targets,
            rows,
            heads: RefCell::default(),
        }
    }
}

fn failed(words: &str) -> Called {
    Called::Failed {
        words: words.into(),
        passing: false,
    }
}

/// A group whose rows could not be read: that says nothing of the group.
fn unread() -> Called {
    Called::Failed {
        words: UNREAD.into(),
        passing: true,
    }
}

impl<T: Target, R: Rows> Requests<'_, T, R> {
    async fn read_heads(&self, group: &Group) -> Result<Option<Vec<i64>>, Failure> {
        let mut heads = Vec::new();
        for member in &group.members {
            match self.rows.head(member.source).await? {
                Some(head) => heads.push(head),
                None => return Ok(None),
            }
        }
        Ok(Some(heads))
    }

    /// How a rebuild that has begun stands by its rows.
    async fn stands(&self, i: usize) -> Called {
        let group = self.targets[i].group();
        let Ok(stored) = self.rows.stored(group).await else {
            // Read again with the next call.
            return Called::Begun;
        };
        match stored.settled(group) {
            true => Called::Done,
            false => self.goes_on(i, &stored),
        }
    }

    fn goes_on(&self, i: usize, stored: &Stored) -> Called {
        let group = self.targets[i].group();
        let heads = self.heads.borrow();
        let held = heads
            .get(&i)
            .and_then(|heads| stored.held_open(group, heads));
        match held {
            Some(_) => failed(BLOCKED),
            None => Called::Begun,
        }
    }

    /// Somebody else has the group. If they rebuild it, that is the rebuild asked for: the host goes
    /// on with one that is under way and never begins another.
    async fn joined(&self, i: usize) -> Called {
        let group = self.targets[i].group();
        let stored = self.rows.stored(group).await;
        if !stored.is_ok_and(|stored| stored.rebuild(group).is_some()) {
            return Called::Held;
        }
        match self.read_heads(group).await {
            Ok(Some(heads)) => {
                self.heads.borrow_mut().insert(i, heads);
                Called::Begun
            }
            _ => Called::Held,
        }
    }

    /// The first step: it resets the group, or goes on with a rebuild that is under way.
    async fn begin(&self, i: usize) -> Called {
        let target = &self.targets[i];
        let Some(_held) = target.hold().await else {
            return self.joined(i).await;
        };
        let group = target.group();
        let heads = match self.read_heads(group).await {
            Ok(Some(heads)) => heads,
            Ok(None) => return Called::Held,
            Err(_) => return unread(),
        };
        self.heads.borrow_mut().insert(i, heads);
        let reply = target.ask(target.verbs().rebuild).await;
        let reply = reply.map_or_else(StepReply::Failed, |reply| wire::step_reply(&reply));
        let step = match reply {
            StepReply::Contended => return self.joined(i).await,
            StepReply::Failed(cause) => {
                let stored = self.rows.stored(group).await;
                let begun = stored.ok().filter(|stored| stored.rebuild(group).is_some());
                let called = begun.map(|stored| self.goes_on(i, &stored));
                return match (called, cause) {
                    // One that only a blocked stream holds open is refused as well.
                    (Some(called @ Called::Failed { .. }), _) => called,
                    // It reset the group and had no time for more.
                    (Some(called), Cause::Overrun | Cause::Waiting) => called,
                    (None, Cause::Overrun) => failed(STEP_OVERRAN),
                    (None, Cause::Waiting) => failed(STEP_WAITS),
                    _ => failed(STEP_FAILED),
                };
            }
            StepReply::Stepped { step, .. } => step,
        };
        if step == Step::Current {
            return failed(NOT_RESET);
        }
        // Best effort, as everywhere: what is recorded expires.
        let _ = self.rows.clear_ready(group).await;
        if step != Step::Completed {
            return Called::Begun;
        }
        // Whole after one step, so no recovery of the schedule records where it is.
        let Ok(stored) = self.rows.stored(group).await else {
            return unread();
        };
        if !stored.settled(group) {
            return failed(UNSETTLED);
        }
        for (member, now) in stored.members.iter().enumerate() {
            let at = now.position.unwrap_or(0);
            if self.rows.record_ready(group, member, at).await.is_err() {
                break;
            }
        }
        Called::Done
    }
}

impl<T: Target, R: Rows> Groups for Requests<'_, T, R> {
    fn named(&self, context: &str, projection: &str) -> Option<usize> {
        self.targets.iter().position(|target| {
            let group = target.group();
            group.context == context && group.projection == projection
        })
    }

    fn of(&self, context: &str) -> Vec<usize> {
        let targets = self.targets.iter().enumerate();
        let of = targets.filter(|(_, target)| target.group().context == context);
        of.map(|(i, _)| i).collect()
    }

    fn reading(&self, checkpoint: &str) -> Option<usize> {
        let reads = |target: &T| member(target.group(), checkpoint).is_some();
        self.targets.iter().position(reads)
    }

    fn lease(&self, group: usize) -> String {
        format!(
            "projection-group:{}",
            self.targets[group].group().runner_name()
        )
    }

    async fn rebuild(&self, group: usize, begun: bool) -> Called {
        match begun {
            true => self.stands(group).await,
            false => self.begin(group).await,
        }
    }

    async fn retry(&self, group: usize, checkpoint: &str, stream: &str) -> Called {
        let target = &self.targets[group];
        let Some(member) = member(target.group(), checkpoint) else {
            return failed(RETRY_FAILED);
        };
        let Some(_held) = target.hold().await else {
            return Called::Held;
        };
        let several = target.group().members.len() > 1;
        let request = retry_request(target.verbs().retry, several.then_some(member), stream);
        match target.ask(&request).await.as_deref() {
            Ok("contended\n") => Called::Held,
            Ok("overrun\n") => failed(RETRY_OVERRAN),
            Ok(reply) => retried(reply).unwrap_or_else(|| failed(RETRY_FAILED)),
            Err(_) => failed(RETRY_FAILED),
        }
    }
}

fn member(group: &Group, checkpoint: &str) -> Option<usize> {
    let mut members = group.members.iter();
    members.position(|member| member.checkpoint == checkpoint)
}

/// The stream's name as hex digits, behind the place of its member in a group of several.
fn retry_request(verb: &str, member: Option<usize>, stream: &str) -> String {
    let member = member.map(|member| format!(" {member}"));
    let stream: String = stream.bytes().map(|byte| format!("{byte:02x}")).collect();
    format!("{verb}{} {stream}", member.unwrap_or_default())
}

/// `retry <owner> <token> <inspected> <applied> <state>`. The retry is over unless it stopped at a
/// cascade or its time; the stream may be blocked as before.
fn retried(reply: &str) -> Option<Called> {
    let words: Vec<&str> = reply.strip_suffix('\n')?.split(' ').collect();
    let ["retry", _, token, inspected, applied, state] = words[..] else {
        return None;
    };
    token.parse::<i64>().ok()?;
    inspected.parse::<u64>().ok()?;
    applied.parse::<u64>().ok()?;
    match state {
        "resolved" | "already-resolved" | "transient" | "poison" | "deferred" => Some(Called::Done),
        "cascade" | "deadline" => Some(Called::Begun),
        _ => None,
    }
}

#[cfg(test)]
#[path = "operator_tests.rs"]
mod tests;
