//! Who has this host's next turn: whoever asked first, or fell due first for a group of the
//! schedule. One that has had its turn is the last to arrive when it asks again, so nobody
//! gets a second turn while another waits for its first. Which of its groups asks is the
//! schedule's choice: it lends time to one that has work before others that have none.
//!
//! Two groups of the schedule may have their turns at the same time when it says so and they
//! hold no database in common. Everything else has the host to itself.
//!
//! The worker's jobs wait here all at once, so many can be ahead of a group. After a job's
//! turn a group that waits or falls due goes first, whatever its place: between two turns of
//! groups comes one job at most. A job never runs beside another, so while a turn that began
//! alone goes on, a group may come in beside it ahead of the jobs that wait. Once that turn
//! has ended they are in line again: a job waits for one such group at most.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{Instant, timeout_at};

/// The schedule gives one group at a time its turn and reads before each, so a group that
/// is next asks a moment later. Whoever came after it waits for that, but no longer than
/// this: a read can take long, or fail.
const COMING_LIMIT: Duration = Duration::from_secs(2);
/// The most sessions two passes open together. One alone may open as many, so the second
/// turn adds none to what a worker needs at most.
const SESSIONS: usize = 8;

/// How the askers that are jobs start, as the host names them.
const JOB: &str = "job:";

/// What a pass needs that another beside it must leave to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Share {
    /// Every database whose rows it writes, or reads beyond its sources' events. The order
    /// in which groups come to one of these is that of their turns.
    pub holds: Vec<&'static str>,
    /// How many sessions it opens.
    pub sessions: usize,
}

impl Share {
    /// Whether both may run at the same time.
    pub fn beside(&self, other: &Share) -> bool {
        self.apart(other) && self.sessions + other.sessions <= SESSIONS
    }

    /// Whether they hold no database in common.
    pub fn apart(&self, other: &Share) -> bool {
        !self.holds.iter().any(|held| other.holds.contains(held))
    }
}

#[derive(Default)]
pub struct Places {
    state: RefCell<State>,
    changed: Notify,
}

#[derive(Default)]
struct State {
    arrivals: u64,
    /// The place of each that has not had its turn since it first asked or fell due. It
    /// stays when a wait ends without a turn.
    kept: BTreeMap<String, u64>,
    /// Groups that fell due and have not asked yet.
    coming: BTreeMap<String, u64>,
    /// Who waits now, by place and then by arrival.
    waiting: BTreeMap<(u64, u64), Asked>,
    /// The groups whose turn the schedule asks for now, and what each needs beside another, if
    /// it may run beside one.
    asks: BTreeMap<String, Option<Share>>,
    /// Who runs, by arrival: one, or two that share.
    running: BTreeMap<u64, Option<Share>>,
    /// Those that run let another in beside them.
    open: bool,
    /// The last turn that began while nobody ran, by arrival.
    alone: Option<u64>,
    /// The last turn was a job's.
    after_job: bool,
}

/// Who asked for a turn.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Asked {
    /// The schedule, for one of its groups.
    Schedule,
    /// The worker, for a group.
    Worker,
    Job,
}

impl State {
    fn arrive(&mut self) -> u64 {
        self.arrivals += 1;
        self.arrivals
    }

    fn place(&mut self, asker: &str) -> u64 {
        if let Some(place) = self.kept.get(asker) {
            return *place;
        }
        let place = self.arrive();
        self.kept.insert(asker.to_owned(), place);
        place
    }

    /// Whether a job stays behind the groups that wait: after another job's turn, and while
    /// only a group could begin.
    fn passes_over(&self, asked: Asked) -> bool {
        let beside = self.open && self.alone.is_some_and(|at| self.running.contains_key(&at));
        asked == Asked::Job
            && (self.after_job || beside)
            && self.waiting.values().any(|other| *other != Asked::Job)
    }

    /// Who has the next turn of those that wait.
    fn first(&self) -> Option<(u64, u64)> {
        let mut waiting = self.waiting.iter();
        let first = waiting.find(|(_, asked)| !self.passes_over(**asked));
        first.map(|(at, _)| *at)
    }

    /// Whether one that needs this may run now.
    fn fits(&self, share: Option<&Share>) -> bool {
        let mut running = self.running.values();
        match (running.next(), running.next(), share) {
            (None, ..) => true,
            (Some(Some(other)), None, Some(share)) => self.open && share.beside(other),
            _ => false,
        }
    }
}

enum Next {
    Go,
    /// Another runs, or waits and came first.
    Behind,
    /// A group that fell due first has yet to ask.
    HeldBack,
}

impl Places {
    /// Gives a group that is about to be scheduled its place before it falls due, so that the
    /// first turns are in the order in which the worker names the groups and not in the one
    /// in which their databases answer. Nobody waits for it meanwhile.
    pub fn expect(&self, group: &str) {
        self.state.borrow_mut().place(group);
    }

    /// The group fell due, and asks once the schedule gets to it. Its place is returned: the
    /// lowest goes first.
    pub fn due(&self, group: &str) -> u64 {
        let mut state = self.state.borrow_mut();
        let place = state.place(group);
        state.coming.insert(group.to_owned(), place);
        place
    }

    /// From now until the group's turn is `over`, whoever asks for it is the schedule. The worker
    /// may ask for the same group, but not meanwhile. `share`: what it needs beside another, if it
    /// may run beside one. A job, or a pass that the worker asks for, may be long and use any
    /// database.
    pub fn asks(&self, group: &str, share: Option<&Share>) {
        let asks = &mut self.state.borrow_mut().asks;
        asks.insert(group.to_owned(), share.cloned());
    }

    /// Whether others may come in beside those that run. It ends with the last of them.
    pub(crate) fn open(&self, open: bool) {
        self.state.borrow_mut().open = open;
        self.changed.notify_waiters();
    }

    /// The schedule's turn of the group ended. `waits`: somebody else had the group or the
    /// host, so it is still waiting for its first pass or step.
    pub fn over(&self, group: &str, waits: bool) {
        let mut state = self.state.borrow_mut();
        state.coming.remove(group);
        state.asks.remove(group);
        if !waits {
            state.kept.remove(group);
        }
        self.changed.notify_waiters();
    }

    /// Waits until nobody is before `asker` and nobody else runs, or only one that it may run
    /// beside. Another may run once what this returns is dropped.
    pub(crate) async fn turn(&self, asker: &str) -> Turn<'_> {
        let waiter = self.join(asker);
        let mut until = None;
        loop {
            // Before looking, so that no change after it is missed.
            let changed = self.changed.notified();
            match self.next(&waiter) {
                Next::Go => break,
                Next::Behind => {
                    until = None;
                    changed.await;
                }
                Next::HeldBack => {
                    let until = *until.get_or_insert_with(|| Instant::now() + COMING_LIMIT);
                    if timeout_at(until, changed).await.is_err() {
                        break;
                    }
                }
            }
        }
        let mut state = self.state.borrow_mut();
        let beside = !state.running.is_empty();
        if !beside {
            state.open = false;
            state.alone = Some(waiter.at.1);
        }
        state.after_job = waiter.asked == Asked::Job;
        state.running.insert(waiter.at.1, waiter.share.clone());
        Turn {
            places: self,
            asker: asker.to_owned(),
            at: waiter.at,
            beside,
        }
    }

    fn join(&self, asker: &str) -> Waiter<'_> {
        let mut state = self.state.borrow_mut();
        state.coming.remove(asker);
        let asked = if state.asks.contains_key(asker) {
            Asked::Schedule
        } else if asker.starts_with(JOB) {
            Asked::Job
        } else {
            Asked::Worker
        };
        let at = (state.place(asker), state.arrive());
        state.waiting.insert(at, asked);
        let share = state.asks.get(asker).cloned().flatten();
        self.changed.notify_waiters();
        Waiter {
            places: self,
            at,
            asked,
            share,
        }
    }

    fn next(&self, waiter: &Waiter<'_>) -> Next {
        let (at, state) = (waiter.at, self.state.borrow());
        if state.first() != Some(at) || !state.fits(waiter.share.as_ref()) {
            return Next::Behind;
        }
        // The schedule asks for the groups in their order, so while one waits no earlier will.
        let asks = state
            .waiting
            .values()
            .any(|asked| *asked == Asked::Schedule);
        let again = state.after_job && waiter.asked == Asked::Job;
        if !asks && state.coming.values().any(|place| again || *place < at.0) {
            return Next::HeldBack;
        }
        Next::Go
    }
}

/// One that waits for as long as this lives.
struct Waiter<'a> {
    places: &'a Places,
    at: (u64, u64),
    asked: Asked,
    share: Option<Share>,
}

impl Drop for Waiter<'_> {
    fn drop(&mut self) {
        self.places.state.borrow_mut().waiting.remove(&self.at);
        self.places.changed.notify_waiters();
    }
}

pub(crate) struct Turn<'a> {
    places: &'a Places,
    asker: String,
    at: (u64, u64),
    /// Another was running already.
    pub(crate) beside: bool,
}

impl Turn<'_> {
    /// It was admitted: the next time it asks, it is the last to arrive.
    pub(crate) fn served(&self) {
        let kept = &mut self.places.state.borrow_mut().kept;
        if kept.get(&self.asker) == Some(&self.at.0) {
            kept.remove(&self.asker);
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.places.state.borrow_mut().running.remove(&self.at.1);
        self.places.changed.notify_waiters();
    }
}
