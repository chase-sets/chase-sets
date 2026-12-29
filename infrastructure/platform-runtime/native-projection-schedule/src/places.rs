//! Who has this host's next turn: whoever asked first, or fell due first for a group of the
//! schedule. One that has had its turn is the last to arrive when it asks again, so nobody
//! gets a second turn while another waits for its first. Which of its groups asks is the
//! schedule's choice: it lends time to one that has work before others that have none.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::{Instant, timeout_at};

/// The schedule gives one group at a time its turn and reads before each, so a group that
/// is next asks a moment later. Whoever came after it waits for that, but no longer than
/// this: a read can take long, or fail.
const COMING_LIMIT: Duration = Duration::from_secs(2);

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
    /// Who waits now, by place and then by arrival, and whether the schedule asked for it.
    waiting: BTreeMap<(u64, u64), bool>,
    running: bool,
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

    /// The schedule's turn of the group ended. `waits`: somebody else had the group or the
    /// host, so it is still waiting for its first pass or step.
    pub fn over(&self, group: &str, waits: bool) {
        let mut state = self.state.borrow_mut();
        state.coming.remove(group);
        if !waits {
            state.kept.remove(group);
        }
        self.changed.notify_waiters();
    }

    /// Waits until nobody else runs and nobody is before `asker`. Another may run once what
    /// this returns is dropped.
    pub(crate) async fn turn(&self, asker: &str) -> Turn<'_> {
        let waiter = self.join(asker);
        let mut until = None;
        loop {
            // Before looking, so that no change after it is missed.
            let changed = self.changed.notified();
            match self.next(waiter.at) {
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
        self.state.borrow_mut().running = true;
        Turn {
            places: self,
            asker: asker.to_owned(),
            place: waiter.at.0,
        }
    }

    fn join(&self, asker: &str) -> Waiter<'_> {
        let mut state = self.state.borrow_mut();
        let scheduled = state.coming.remove(asker).is_some();
        let at = (state.place(asker), state.arrive());
        state.waiting.insert(at, scheduled);
        self.changed.notify_waiters();
        Waiter { places: self, at }
    }

    fn next(&self, at: (u64, u64)) -> Next {
        let state = self.state.borrow();
        if state.running || state.waiting.keys().next() != Some(&at) {
            return Next::Behind;
        }
        // The schedule asks for one group at a time, so while one waits no other will ask.
        let asks = state.waiting.values().any(|scheduled| *scheduled);
        if !asks && state.coming.values().any(|place| *place < at.0) {
            return Next::HeldBack;
        }
        Next::Go
    }
}

/// One that waits for as long as this lives.
struct Waiter<'a> {
    places: &'a Places,
    at: (u64, u64),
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
    place: u64,
}

impl Turn<'_> {
    /// It was admitted: the next time it asks, it is the last to arrive.
    pub(crate) fn served(&self) {
        let kept = &mut self.places.state.borrow_mut().kept;
        if kept.get(&self.asker) == Some(&self.place) {
            kept.remove(&self.asker);
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.places.state.borrow_mut().running = false;
        self.places.changed.notify_waiters();
    }
}
