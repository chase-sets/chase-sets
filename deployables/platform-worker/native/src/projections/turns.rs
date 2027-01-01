//! How long an event takes from its commit to the end of the turn that applied it. A TypeScript worker
//! measures it the same way (`infrastructure/platform-runtime/projection-schedule-wakes.ts`), so the two
//! can be compared.
use crate::heard::object;
use chase_sets_projection_schedule::{decide::Member, postgres::wakes::Commit};
use serde_json::Value;
use std::{cell::RefCell, collections::BTreeMap, time::Duration};

/// A group that took longer has another worker, a blocked stream or a rebuild before the event.
const LIMIT: Duration = Duration::from_secs(300);

/// Of one checkpoint. Times are since the epoch.
#[derive(Default)]
struct Place {
    /// Where it stands, and when that was first told.
    reached: Option<(u64, Duration)>,
    /// An event that it is not past yet, and when that was made. Those that come meanwhile are mostly
    /// applied with it.
    open: Option<(u64, Duration)>,
}

pub struct Turns<'a> {
    members: Vec<&'a Member>,
    places: RefCell<BTreeMap<&'static str, Place>>,
    took: fn(Duration),
}

impl<'a> Turns<'a> {
    pub fn new(members: Vec<&'a Member>, took: fn(Duration)) -> Self {
        let places = members.iter().map(|of| (of.checkpoint, Place::default()));
        Self {
            places: RefCell::new(places.collect()),
            members,
            took,
        }
    }

    /// What was heard of the commits of a source. Only who handles one of the events waits for a turn.
    pub fn told(&self, source: &str, commits: &[Commit], now: Duration) {
        let mut places = self.places.borrow_mut();
        for commit in commits {
            let at = Duration::from_millis(commit.at);
            let handles = |of: &&&Member| {
                let has = |name: &&str| commit.event_types.iter().any(|told| told == name);
                of.source == source && of.event_types.iter().any(has)
            };
            for member in self.members.iter().filter(handles) {
                let Some(place) = places.get_mut(member.checkpoint) else {
                    continue;
                };
                let is_open = |(_, at): (u64, Duration)| now.saturating_sub(at) < LIMIT;
                if place.open.is_some_and(is_open) {
                    continue;
                }
                let passed = place
                    .reached
                    .filter(|(reached, _)| *reached >= commit.first);
                place.open = match passed {
                    // The turn was quicker than the news of the commit.
                    Some((_, then)) => {
                        (self.took)(then.saturating_sub(at));
                        None
                    }
                    None => Some((commit.first, at)),
                };
            }
        }
    }

    /// One line of the groups' schedule, told at `now`. It leaves alone what says nothing of a checkpoint.
    pub fn hear(&self, line: &str, now: Duration) {
        let Some(event) = object(line) else {
            return;
        };
        let status = event.get("status").map(|status| &status["subscriptions"]);
        let mut places = self.places.borrow_mut();
        for of in status.and_then(Value::as_array).into_iter().flatten() {
            let position = of["lastGlobalPosition"].as_str();
            let position = position.and_then(|text| text.parse::<u64>().ok());
            let place = of["checkpointKey"]
                .as_str()
                .and_then(|key| places.get_mut(key));
            let (Some(position), Some(place)) = (position, place) else {
                continue;
            };
            if place
                .reached
                .is_some_and(|(reached, _)| reached == position)
            {
                continue;
            }
            place.reached = Some((position, now));
            if let Some((_, at)) = place.open.take_if(|(awaited, _)| position >= *awaited) {
                let took = now.saturating_sub(at);
                if took < LIMIT {
                    (self.took)(took);
                }
            }
        }
    }
}

#[cfg(test)]
#[path = "turns_tests.rs"]
mod tests;
