//! How each projection group fares, as the alerts and the dashboard read it: the gauges that the
//! TypeScript worker exports for its groups (`recordProjectionStatus`, `trackProjectionPasses` and `trackScheduleWait` in
//! `infrastructure/observability/index.ts`), by the same names and labels, from what the groups'
//! schedule tells.
use crate::{heard::object, known};
use chase_sets_observability::{KeyValue, gauge};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

/// For how long what was told of a group holds while nothing says that it still does.
const HOLDS: Duration = Duration::from_secs(300);
/// A group that fails is tried again within its backoff (60 s at most) and one pass or step of a
/// recovery (165 s at most). After a longer silence nobody here is trying it.
const RETRIED: Duration = Duration::from_secs(240);

/// Where one of a group's subscriptions is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Position {
    /// Whether a checkpoint was read. Until then the rest means nothing.
    is_known: bool,
    reached: u64,
    head: u64,
    is_blocked: bool,
}

impl Position {
    fn read(of: &Value) -> Self {
        let position = |name: &str| of[name].as_str().and_then(|text| text.parse().ok());
        Self {
            is_known: of["initialized"] == true,
            reached: position("lastGlobalPosition").unwrap_or(0),
            head: position("sourceHeadGlobalPosition").unwrap_or(0),
            is_blocked: of["blockedStreamCount"].as_u64().is_some_and(|n| n > 0),
        }
    }

    fn has_moved(self, before: Self) -> bool {
        before.is_known && self.is_known && self.reached > before.reached
    }

    /// Whether a source of a group with independent sources is stuck: it has a blocked stream, or it
    /// did not move between two looks although it was behind. Without an earlier look, to be behind
    /// is enough: a pass says nothing of the source that it left there.
    fn is_stuck(self, before: Option<Self>) -> bool {
        let reached = if self.is_known { self.reached } else { 0 };
        self.is_blocked
            || match before.filter(|before| before.is_known && self.is_known) {
                None => reached < self.head,
                Some(before) => reached < before.head && reached <= before.reached,
            }
    }
}

/// Whether the subscription that keeps a group from completing moved between two looks. They run in
/// order, so it is the first that did not get as far as its source was at the earlier look. Those
/// before it follow every new event, which says nothing of the one that is stuck.
fn holder_moved(before: &[Position], after: &[Position]) -> bool {
    let mut looks = before.iter().zip(after);
    let is_held = |(was, now): &(&Position, &Position)| {
        !(was.is_known && now.is_known) || now.reached < was.head
    };
    match looks.clone().find(is_held) {
        Some((was, now)) => now.has_moved(*was),
        None => looks.any(|(was, now)| now.has_moved(*was)),
    }
}

struct Status {
    blocked: u64,
    poison: u64,
    /// Until when it holds.
    until: Duration,
}

/// One group. Times are since the epoch.
struct Pass {
    labels: Vec<KeyValue>,
    /// Those it reads and the one it writes.
    contexts: Vec<String>,
    /// Its sources do not wait for one another, so a pass that completed may have left one stuck.
    is_independent: bool,
    status: Option<Status>,
    /// Where its subscriptions are, as last told.
    positions: Vec<Position>,
    before: Option<Vec<Position>>,
    failed: Option<Duration>,
    progressed: Duration,
}

impl Pass {
    /// `group`: what the schedule is told of it.
    fn new(group: &'static Value, environment: &'static str) -> Option<(&'static str, Self)> {
        let name = group["group"].as_str()?;
        let status = &group["status"];
        let subscriptions = status["subscriptions"].as_array()?;
        let sources = subscriptions.iter().map(|of| &of["sourceContextName"]);
        let contexts = sources.chain([&status["targetContextName"]]);
        let label = |name: &'static str, of: &str| Some(KeyValue::new(name, status[of].as_str()?));
        let pass = Self {
            labels: vec![
                KeyValue::new("environment", environment),
                label("target_context", "targetContextName")?,
                label("projection", "projectionName")?,
            ],
            contexts: contexts
                .filter_map(|of| Some(of.as_str()?.into()))
                .collect(),
            is_independent: known::is_independent(name),
            status: None,
            positions: vec![Position::default(); subscriptions.len()],
            before: None,
            failed: None,
            progressed: Duration::ZERO,
        };
        Some((name, pass))
    }

    fn is_told(&mut self, status: &Value, now: Duration) {
        let counts = (
            status["blockedStreamCount"].as_u64(),
            status["poisonEventCount"].as_u64(),
        );
        if let (Some(blocked), Some(poison)) = counts {
            self.status = Some(Status {
                blocked,
                poison,
                until: now + HOLDS,
            });
        }
        if let Some(subscriptions) = status["subscriptions"].as_array() {
            self.positions = subscriptions.iter().map(Position::read).collect();
        }
    }

    /// A pass ended. A group whose sources are independent has not got on while one of them is stuck,
    /// however far the others get.
    fn ended(&mut self, is_complete: bool, now: Duration) {
        let before = |at: usize| self.before.as_ref().and_then(|of| of.get(at)).copied();
        let mut looks = self.positions.iter().enumerate();
        let is_stuck = self.is_independent && looks.any(|(at, of)| of.is_stuck(before(at)));
        if is_complete && !is_stuck {
            self.failed = None;
            self.progressed = now;
            if !self.is_independent {
                return;
            }
        } else {
            self.failed = Some(now);
            let has_moved = |before: &Vec<_>| holder_moved(before, &self.positions);
            if !is_stuck && self.before.as_ref().is_some_and(has_moved) {
                self.progressed = now;
            }
        }
        self.before = Some(self.positions.clone());
    }

    fn is_unfinished(&self, now: Duration) -> bool {
        self.failed
            .is_some_and(|failed| now.saturating_sub(failed) <= RETRIED)
    }
}

struct Groups {
    passes: BTreeMap<&'static str, Pass>,
    /// The contexts that the schedule cannot read.
    unread: BTreeSet<String>,
    /// Since when a group with something to do has had no turn.
    waits: Duration,
    environment: &'static str,
}

#[derive(Clone)]
pub struct Passes(Arc<Mutex<Groups>>);

impl Passes {
    /// Of every group, since a worker without Node runs them all.
    pub fn new(environment: &'static str) -> Self {
        let passes = known::groups().filter_map(|group| Pass::new(group, environment));
        Self(Arc::new(Mutex::new(Groups {
            passes: passes.collect(),
            unread: BTreeSet::new(),
            waits: Duration::ZERO,
            environment,
        })))
    }

    fn groups(&self) -> MutexGuard<'_, Groups> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// One line of the groups' schedule, told at `now`. Others it leaves alone.
    pub fn hear(&self, line: &str, now: Duration) {
        let Some(event) = object(line) else {
            return;
        };
        let is = |name: &str, value: &str| event.get(name).is_some_and(|of| of == value);
        let mut groups = self.groups();
        let Groups {
            passes,
            unread,
            waits,
            ..
        } = &mut *groups;
        if is("event", "unread") {
            *unread = names(&event).collect();
        } else if is("event", "looked") {
            let waited = event.get("waitedMs").and_then(Value::as_u64);
            *waits = now.saturating_sub(Duration::from_millis(waited.unwrap_or(0)));
            // Every group is looked at each time, so what was told of them still holds.
            for pass in passes.values_mut() {
                let is_read = !pass.contexts.iter().any(|name| unread.contains(name));
                if let Some(status) = pass.status.as_mut().filter(|_| is_read) {
                    status.until = now + HOLDS;
                }
            }
        }
        let group = event.get("group").and_then(Value::as_str);
        let Some(pass) = group.and_then(|name| passes.get_mut(name)) else {
            return;
        };
        if let Some(status) = event.get("status").filter(|_| is("event", "status")) {
            pass.is_told(status, now);
        } else if is("event", "completed") {
            pass.ended(true, now);
        } else if (is("event", "failed") && !is("stage", "readiness"))
            || (is("event", "recovery") && is("outcome", "failed"))
        {
            pass.ended(false, now);
        }
    }

    /// Every gauge with its values of `now`, one for each group.
    fn values(&self, of: Gauge, now: Duration) -> Vec<(f64, Vec<KeyValue>)> {
        let groups = self.groups();
        let values = groups.passes.values().filter_map(|pass| {
            let status = || pass.status.as_ref();
            let value = match of {
                Gauge::Blocked => status()?.blocked as f64,
                Gauge::Poison => status()?.poison as f64,
                // Goes on only while it holds, by which a reader knows what is out of date.
                Gauge::Observed => status()?.until.min(now).as_secs_f64(),
                Gauge::Unfinished => f64::from(u8::from(pass.is_unfinished(now))),
                Gauge::Progressed => pass.progressed.as_secs_f64(),
            };
            Some((value, pass.labels.clone()))
        });
        values.collect()
    }

    /// For how long a group with something to do has had no turn. It goes on rising while the schedule
    /// tells nothing.
    fn waited(&self, now: Duration) -> f64 {
        now.saturating_sub(self.groups().waits).as_secs_f64()
    }

    /// Call it once, after the exporter has started.
    pub fn export(&self, now: fn() -> Duration) {
        let environment = {
            let mut groups = self.groups();
            groups.waits = now();
            groups.environment
        };
        let passes = self.clone();
        gauge(WAITED, move || {
            [(
                passes.waited(now()),
                vec![KeyValue::new("environment", environment)],
            )]
        });
        for (of, name) in GAUGES {
            let passes = self.clone();
            gauge(name, move || passes.values(of, now()));
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Gauge {
    Blocked,
    Poison,
    Observed,
    Unfinished,
    Progressed,
}

const WAITED: &str = "chase_sets_projection_schedule_waited_seconds";
const GAUGES: [(Gauge, &str); 5] = [
    (Gauge::Blocked, "chase_sets_projection_blocked_streams"),
    (Gauge::Poison, "chase_sets_projection_poison_events"),
    (
        Gauge::Observed,
        "chase_sets_projection_status_observed_timestamp_seconds",
    ),
    (Gauge::Unfinished, "chase_sets_projection_pass_unfinished"),
    (
        Gauge::Progressed,
        "chase_sets_projection_pass_progress_timestamp_seconds",
    ),
];

fn names(event: &Map<String, Value>) -> impl Iterator<Item = String> {
    let names = event.get("contexts").and_then(Value::as_array);
    let names = names.into_iter().flatten();
    names.filter_map(|name| Some(name.as_str()?.to_owned()))
}

#[cfg(test)]
#[path = "passes_tests.rs"]
mod tests;
