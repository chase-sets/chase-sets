//! Bulk promotion of a set waits while the pages that show its cards are far behind, as
//! `createPromotionReaderWait` decides it. Every promoted card writes events that the admin item
//! list, search and the item pages apply, and a queue of sets can write them faster than that. So
//! no lane claims a further card of a set's promotion while one of these readers is more than
//! `WAIT_ABOVE` events behind, until each is at `RESUME_AT` or nearer. A card that is claimed is
//! finished, and nothing else waits.
//!
//! A reader is not waited for that this worker does not run, that is being rebuilt, or that is
//! behind and does not move. This is the decision alone. Its caller reads, and keeps the time.
use crate::candidate;
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, time::Duration};

pub const WAIT_ABOVE: i64 = 1_000;
pub const RESUME_AT: i64 = 500;
/// One read for all lanes of a process at most this often, and none while no set is promoted.
pub const CHECK: Duration = Duration::from_secs(5);
/// How long a reader may be over the limit without moving before promotion goes on without it.
pub const STALLED: Duration = Duration::from_secs(5 * 60);
/// How long after the last claimed card the readers are still watched.
pub const ACTIVE: Duration = Duration::from_secs(60);
/// What takes longer to read counts as unread.
pub const READ_LIMIT: Duration = Duration::from_secs(2);
const UNREAD_TOLD: Duration = Duration::from_secs(60);
const WAITING_TOLD: Duration = Duration::from_secs(5 * 60);

/// The jobs that wait.
pub const WAITING: &[&str] = &[candidate::PROMOTION, candidate::RETIRED];

/// How far one reader is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lag {
    pub context: &'static str,
    pub projection: &'static str,
    /// None where this worker does not run it.
    pub stored: Option<Stored>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stored {
    /// Events of Catalog its checkpoint is behind.
    pub behind: i64,
    pub checkpoint: i64,
    /// Its rows are being written anew, or have to be.
    pub is_rebuilt: bool,
}

/// A line for the log: a warning or not.
#[derive(Debug, Clone, PartialEq)]
pub struct Line {
    pub is_warning: bool,
    pub told: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Passed {
    NotMounted,
    Rebuilt,
    Stalled,
}

/// What the lanes of one process know together. Times are since any one moment.
#[derive(Debug, Default)]
pub struct Wait {
    /// Since when it waits.
    since: Option<Duration>,
    waiting_told: Duration,
    unread_told: Option<Duration>,
    claimed: Option<Duration>,
    checked: Option<Duration>,
    /// Readers over the limit at every check since then, and their checkpoint.
    over: BTreeMap<String, (i64, Duration)>,
    passed: BTreeMap<String, Passed>,
    lines: Vec<Line>,
}

impl Wait {
    /// A lane claimed a card of a set's promotion.
    pub fn claimed(&mut self, at: Duration) {
        self.claimed = Some(at);
    }

    pub fn is_waiting(&self) -> bool {
        self.since.is_some()
    }

    /// Whether the readers are to be read now. Then `read` follows.
    pub fn is_due(&mut self, at: Duration) -> bool {
        let is_active = self.claimed.is_some_and(|claimed| at - claimed < ACTIVE);
        if !self.is_waiting() && !is_active {
            self.over.clear();
            return false;
        }
        let is_due = self.checked.is_none_or(|checked| at - checked >= CHECK);
        if is_due {
            self.checked = Some(at);
        }
        is_due
    }

    /// Takes what was read, or that nothing could be. True where it has to be told whether a set's
    /// promotion is left (`left`) before it goes on waiting.
    pub fn read(&mut self, at: Duration, read: Result<&[Lag], &str>) -> bool {
        let lags = match read {
            Ok(lags) => lags,
            Err(why) => {
                self.unread(at, why);
                return false;
            }
        };
        let mut worst = 0;
        for lag in lags {
            if let Some(behind) = self.waited_for(lag, at) {
                worst = worst.max(behind);
            }
        }
        let Some(since) = self.since else {
            if worst > WAIT_ABOVE {
                (self.since, self.waiting_told) = (Some(at), at);
                self.tell("wait_started", readers(lags));
            }
            return false;
        };
        if worst <= RESUME_AT {
            self.end(at - since, lags);
            return false;
        }
        if at - self.waiting_told < WAITING_TOLD {
            return false;
        }
        self.waiting_told = at;
        true
    }

    /// Whether a set's promotion is queued or running. None where that could not be read, which
    /// counts as one that is.
    pub fn left(&mut self, at: Duration, is_left: Option<bool>, lags: &[Lag]) {
        let Some(since) = self.since else { return };
        if is_left == Some(false) {
            return self.end(at - since, lags);
        }
        let mut told = readers(lags);
        told.insert("waitedMs".into(), millis(at - since));
        self.tell("wait_continues", told);
    }

    /// The lines since this was last asked.
    pub fn lines(&mut self) -> Vec<Line> {
        std::mem::take(&mut self.lines)
    }

    /// Nothing waits on a guess.
    fn unread(&mut self, at: Duration, why: &str) {
        self.since = None;
        self.over.clear();
        if self.unread_told.is_none_or(|told| at - told >= UNREAD_TOLD) {
            self.unread_told = Some(at);
            self.warn("lag_unread", Map::from_iter([("cause".into(), json!(why))]));
        }
    }

    fn end(&mut self, waited: Duration, lags: &[Lag]) {
        self.since = None;
        let mut told = readers(lags);
        told.insert("waitedMs".into(), millis(waited));
        self.tell("wait_ended", told);
    }

    /// How far a reader is behind that is waited for. What changes about one that is not is told.
    fn waited_for(&mut self, lag: &Lag, at: Duration) -> Option<i64> {
        let name = name(lag);
        let was = self.passed.get(&name).copied();
        let limit = match self.is_waiting() {
            true => RESUME_AT,
            false => WAIT_ABOVE,
        };
        let mut unmoved = Duration::ZERO;
        let over = lag.stored.as_ref();
        match over.filter(|stored| !stored.is_rebuilt && stored.behind > limit) {
            None => {
                self.over.remove(&name);
            }
            Some(stored) => match self.over.get(&name) {
                Some((checkpoint, since)) if *checkpoint == stored.checkpoint => {
                    unmoved = at - *since;
                }
                _ => {
                    self.over.insert(name.clone(), (stored.checkpoint, at));
                }
            },
        }
        let passed = match &lag.stored {
            None => Some(Passed::NotMounted),
            Some(stored) if stored.is_rebuilt => Some(Passed::Rebuilt),
            Some(stored) => {
                let is_still = was == Some(Passed::Stalled) && stored.behind > WAIT_ABOVE;
                (is_still || unmoved >= STALLED).then_some(Passed::Stalled)
            }
        };
        if passed != was {
            self.passed_over(lag, name, was, passed, unmoved);
        }
        match passed {
            None => lag.stored.as_ref().map(|stored| stored.behind),
            Some(_) => None,
        }
    }

    fn passed_over(
        &mut self,
        lag: &Lag,
        name: String,
        was: Option<Passed>,
        passed: Option<Passed>,
        unmoved: Duration,
    ) {
        let mut told = described(lag);
        let Some(now) = passed else {
            self.passed.remove(&name);
            if was != Some(Passed::NotMounted) {
                self.tell("wait_rearmed", told);
            }
            return;
        };
        self.passed.insert(name, now);
        match now {
            Passed::Stalled => {
                let checkpoint = lag.stored.as_ref().map(|stored| stored.checkpoint);
                told.insert("checkpoint".into(), json!(checkpoint));
                told.insert("unmovedMs".into(), millis(unmoved));
                told.extend(limits());
                self.warn("stalled", told);
            }
            Passed::Rebuilt => self.tell("rebuilding", told),
            Passed::NotMounted => self.tell("not_mounted", told),
        }
    }

    fn tell(&mut self, what: &str, told: Map<String, Value>) {
        self.say(false, what, told);
    }

    fn warn(&mut self, what: &str, told: Map<String, Value>) {
        self.say(true, what, told);
    }

    fn say(&mut self, is_warning: bool, what: &str, told: Map<String, Value>) {
        let mut line = Map::new();
        let operation = format!("catalog.promotion.reader_{what}");
        line.insert("operation".into(), operation.into());
        line.extend(told);
        let told = Value::Object(line);
        self.lines.push(Line { is_warning, told });
    }
}

fn name(lag: &Lag) -> String {
    format!("{}.{}", lag.context, lag.projection)
}

fn described(lag: &Lag) -> Map<String, Value> {
    let behind = lag.stored.as_ref().map(|stored| stored.behind);
    Map::from_iter([
        ("reader".into(), json!(name(lag))),
        ("eventsBehind".into(), json!(behind)),
    ])
}

fn limits() -> Map<String, Value> {
    Map::from_iter([
        ("waitAboveEvents".into(), json!(WAIT_ABOVE)),
        ("resumeAtEvents".into(), json!(RESUME_AT)),
    ])
}

fn readers(lags: &[Lag]) -> Map<String, Value> {
    let readers: Vec<Value> = lags.iter().map(described).map(Value::Object).collect();
    let mut told = Map::from_iter([("readers".into(), json!(readers))]);
    told.extend(limits());
    told
}

fn millis(time: Duration) -> Value {
    json!(u64::try_from(time.as_millis()).unwrap_or(u64::MAX))
}

#[cfg(test)]
#[path = "wait_tests.rs"]
mod tests;
