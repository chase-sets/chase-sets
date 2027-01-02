//! The schedule itself: once a second it looks at every context for itself, and one group
//! at a time has its turn, a pass or one step of a recovery, in the order in which they
//! fell due and in line with whatever else the host runs. A context that does not answer
//! holds up only the groups that use it.
//!
//! Where the worker asks for it, a second group may have a turn beside the first: one with
//! little to do, whose databases neither the first nor a group before it needs.
use crate::decide::{
    Confirmed, Group, IDLE_PASS_INTERVAL_MS, Next, Ran, Rebuild, Seen, Standing, Stored,
    StoredMember,
};
use crate::pace::{Ended, Pace, rest_ms};
use crate::places::Share;
use crate::postgres::{Advance, ContextRows, Databases, Receipt};
use crate::recent::{Ahead, Reading, Recent, ahead};
use crate::recovery::{Step, Steps, Then};
use crate::status::Template;
use crate::{Cause, Failure};
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::future::Future;
use std::hash::{BuildHasher, RandomState};
use std::pin::Pin;
use std::task::Poll;
use std::time::Duration;
use time::OffsetDateTime;
use tokio::sync::{Mutex, MutexGuard, Notify};
use tokio::time::{Instant, sleep, sleep_until};

/// One group the worker asked to have scheduled.
pub struct Scheduled {
    pub group: Group,
    pub template: Template,
    /// What it needs beside another. None: it has the host to itself.
    pub share: Option<Share>,
}

/// Which groups may have a turn beside another.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Beside {
    None,
    /// Those with little to do.
    Small,
    /// Those first, else one with a page to do or more.
    Any,
}

/// Keeps a pass or recovery that the worker asks of a group itself apart from the turns
/// the schedule gives it. It outlives a schedule.
#[derive(Default)]
pub struct Gate {
    turn: Mutex<()>,
    recovering: Cell<bool>,
}

impl Gate {
    /// Waits for the turn under way; the schedule leaves the group alone until the guard is
    /// dropped. None while a recovery is under way, which can take many turns.
    pub async fn hold(&self) -> Option<MutexGuard<'_, ()>> {
        if self.recovering.get() {
            return None;
        }
        let held = self.turn.lock().await;
        (!self.recovering.get()).then_some(held)
    }
}

/// How far a turn got when it failed: the TypeScript dispatcher's stages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Before,
    Lease,
    Run,
    After,
    Confirm,
    Readiness,
}

impl Stage {
    pub fn word(self) -> &'static str {
        match self {
            Stage::Before => "before",
            Stage::Lease => "lease",
            Stage::Run => "run",
            Stage::After => "after",
            Stage::Confirm => "confirm",
            Stage::Readiness => "readiness",
        }
    }
}

/// How a group's recovery stands, as the TypeScript recovery reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recovery {
    Recovered,
    Contended,
    /// The rebuild has replayed everything and waits for a blocked stream.
    Blocked,
    Failed(&'static str),
}

/// What the worker is told, by index of the group.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// The group's status as last read.
    Status {
        group: usize,
        status: Value,
    },
    /// A pass was confirmed, or the group was found to need none after a failure.
    Completed {
        group: usize,
    },
    Failed {
        group: usize,
        stage: Stage,
        failure: Failure,
    },
    Recovery {
        group: usize,
        outcome: Recovery,
    },
    /// A recovery's first step here is done and others follow. A long rebuild tells nothing else until it ends.
    Recovering {
        group: usize,
    },
    /// The contexts that go unread, whenever they change.
    Unread {
        contexts: Vec<&'static str>,
    },
    /// Every context has been looked at since this was last told, so what was told before
    /// holds, but for the contexts that go unread. `waited`: the longest that a group with
    /// something to do has gone without a turn.
    Looked {
        waited: Duration,
    },
}

pub enum RunReply {
    Ran(Ran),
    Contended,
    Failed(Cause),
}

pub enum StepReply {
    Stepped { token: i64, step: Step },
    Contended,
    Failed(Cause),
}

/// What runs a scheduled group, by its index. Each call takes the group's own lease and
/// keeps to its own time limit.
pub trait Host {
    fn run(&self, group: usize) -> impl Future<Output = RunReply>;
    fn recover(&self, group: usize) -> impl Future<Output = StepReply>;
    /// Why a database that the group's passes open is known to let nobody in, if one is.
    fn refuses(&self, group: usize) -> Option<Cause>;
    /// The group waits for a turn from now on: its place among all that the host runs.
    fn due(&self, group: usize) -> u64;
    /// Its turn ended. `waits`: somebody else had the group or the host.
    fn over(&self, group: usize, waits: bool);
    fn report(&self, event: Event);
}

/// The rows of the groups and of the control plane.
#[allow(async_fn_in_trait)]
pub trait Store {
    async fn tick(&self, context: &str, groups: &[&Group]) -> Result<ContextRows, Failure>;
    async fn stored(&self, group: &Group) -> Result<Stored, Failure>;
    /// None while an append takes longer than `patience`.
    async fn head(&self, source: &str, patience: Duration) -> Result<Option<i64>, Failure>;
    async fn restore_zero_marker(&self, group: &Group, member: usize) -> Result<(), Failure>;
    async fn lease_held(&self, group: &Group) -> Result<bool, Failure>;
    async fn publish(&self, receipt: &Receipt<'_>) -> Result<bool, Failure>;
    async fn publish_held_open(
        &self,
        group: &Group,
        stored: &Stored,
        status: &Value,
    ) -> Result<(), Failure>;
    async fn record_ready(
        &self,
        group: &Group,
        member: usize,
        position: i64,
    ) -> Result<(), Failure>;
    async fn clear_ready(&self, group: &Group) -> Result<(), Failure>;
    /// The types of the events a source took after `after` and up to `through`.
    async fn recent(&self, source: &str, after: i64, through: i64) -> Result<Recent, Failure>;
    /// Moves the checkpoints from `before` to where `after` has them, under the group's own
    /// lease, and publishes `status` as a pass does.
    async fn advance(
        &self,
        group: &Group,
        before: &Stored,
        after: &Stored,
        status: &Value,
    ) -> Result<Advance, Failure>;
}

/// What the schedule is told of its sources between its own looks.
#[derive(Default)]
pub struct Looks {
    asked: RefCell<BTreeSet<String>>,
    told: Notify,
}

impl Looks {
    /// An event has been stored in `source`, so the schedule reads at once where that ends. One
    /// that feeds no group is passed over, and what is told while no schedule runs is forgotten.
    pub fn look_now(&self, source: &str) {
        let mut asked = self.asked.borrow_mut();
        if !asked.contains(source) {
            asked.insert(source.to_owned());
        }
        self.told.notify_one();
    }
}

/// Schedules the groups until `stop`, then ends once the turn under way has. `gates`: one
/// for each group.
#[allow(clippy::too_many_arguments)]
pub async fn schedule<H: Host>(
    groups: &[Scheduled],
    gates: &[&Gate],
    databases: &Databases<'_>,
    host: &H,
    poll: Duration,
    beside: Beside,
    looks: &Looks,
    stop: impl Future<Output = ()>,
) {
    // Its first look reads every source anyway.
    looks.asked.take();
    let schedule = Schedule::new(groups, gates, databases, host, poll, beside);
    tokio::select! {
        // The schedule's own end is the only one.
        biased;
        () = schedule.run(stop) => {}
        () = schedule.told(looks) => {}
    }
}

/// A look at a context costs one read, so it comes no more often.
const LOOK_INTERVAL: Duration = Duration::from_secs(1);
/// The least between two reads of a source's end that it was told to read at once, and how many
/// times as long as the last read took. Whoever appends waits for such a read, so the longer it
/// takes the less often it comes, but never less often than without being told.
const EARLY_INTERVAL: Duration = Duration::from_millis(100);
const EARLY_REST: u32 = 5;
/// How long a context is left alone after a read that failed.
const PAUSE: Duration = Duration::from_secs(5);
/// How long a fenced read waits for the appends under way: twice as long after each try in
/// vain, half as long after one that was not. Appends may overlap without a gap, but those
/// that come later queue behind the read, so it needs only as long as the ones before it
/// take. A look at the rows shares its connection and must not run out of time meanwhile.
const FIRST_PATIENCE: Duration = Duration::from_millis(250);
const LONGEST_PATIENCE: Duration = Duration::from_secs(4);
/// Once appends have kept the read waiting for this long, where the source ends counts as
/// unread. A pass of the TypeScript dispatcher gives up on it after as long.
const APPENDS_LIMIT: Duration = Duration::from_secs(165);
/// How long a group that has nothing to handle, or not for sure, lets those that have go
/// first. After that the order is the one in which they fell due.
const EXTRA_WAIT: Duration = Duration::from_secs(2);
/// How many events a pass reads at most from each source. A group that is further behind
/// has as much to do as a pass can, and so no turn beside another.
const PAGE: i64 = 100;
/// Nor has one whose last pass took this long, however little it had to do.
const LONG_TURN: Duration = Duration::from_secs(3);
/// How often it is told that they go on, at most.
const LOOKED_INTERVAL: Duration = Duration::from_secs(30);

/// A rebuild that only a blocked stream holds open, as last found.
struct HeldOpen {
    rebuild: Rebuild,
    stored: Stored,
    at: Instant,
}

/// A recovery under way.
struct Recovering {
    steps: Steps,
    /// Where the sources ended before its first step.
    heads: Vec<i64>,
    /// Whether the worker was told of it.
    told: bool,
}

/// What lies between a group's checkpoints and the ends of its sources, by how soon somebody
/// may notice.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
enum Work {
    /// Nothing, or not for sure: it owes a pass, or fails, or is to be rebuilt.
    #[default]
    None,
    /// So many events that they were not read.
    Backlog,
    /// An event that it handles.
    Event,
}

impl From<Ahead> for Work {
    fn from(ahead: Ahead) -> Self {
        match ahead {
            Ahead::Handled(_) => Work::Event,
            Ahead::Far => Work::Backlog,
            Ahead::Ignored(_) | Ahead::Unknown => Work::None,
        }
    }
}

#[derive(Default)]
struct Track {
    seen: Seen,
    pace: Pace,
    /// Waits for its turn, or has it.
    queued: bool,
    due: Option<Instant>,
    /// It is not due yet only because its last turn left nothing to do.
    quiet: bool,
    /// Somebody has told of an event in one of its sources since its last turn began.
    told_of: bool,
    /// Where the checkpoints that it awaits were when its turn began. Kept until the next one
    /// if an event waited.
    waited: Option<Vec<Awaited>>,
    /// It has its turn before it was due, because one of those has moved.
    early: bool,
    /// Since when it has been queued.
    since: Option<Instant>,
    /// Since when it has had something to do without a turn of its own, and where its
    /// checkpoints were then, if that was known.
    wants: Option<(Instant, Option<i64>)>,
    /// Its place, and when it was given it, by `Schedule::clock`.
    arrived: (u64, u64),
    /// When its last turn began, by the same clock.
    turned: u64,
    /// What waits for it, as last looked at.
    work: Work,
    /// Its last pass that applied events took long, with its wait for the host.
    slow: bool,
    /// Its last turn found a database that refuses the host.
    refused: bool,
    failing: bool,
    /// Until when it needs no pass while nothing new comes; None before its first one.
    rests_until: Option<Instant>,
    recovering: Option<Recovering>,
    held_open: Option<HeldOpen>,
    /// What the last status told of the group's health.
    told: Option<Health>,
    /// And of how far its checkpoints were.
    told_to: Vec<Option<i64>>,
    /// Its checkpoints may be past the readiness that is recorded of them.
    unready: bool,
}

impl Track {
    /// Whether an event that was told of ends the time in which the group is left alone. The
    /// time after a failure, or beside another worker's pass, goes on.
    fn ends_rest(&self) -> bool {
        self.quiet && self.told_of
    }

    /// Whether the group is further than was last told, and nowhere behind that.
    fn went_on(&self, stored: &Stored) -> bool {
        let mut told = stored.members.iter().zip(&self.told_to);
        told.clone().any(|(member, told)| member.position > *told)
            && told.all(|(member, told)| member.position >= *told)
    }
}

/// A checkpoint of another group: its source, and how far it was as last read, if it was. One that
/// another worker moved since then brings a turn that finds nothing new, once.
type Awaited = (&'static str, Option<i64>);

/// The part of a status that an alert reads and that a pass need not have changed.
#[derive(PartialEq, Eq)]
struct Health {
    revision: Option<i64>,
    state: Option<String>,
    blocked: Vec<(i64, i64)>,
}

impl Health {
    fn of(stored: &Stored) -> Self {
        Self {
            revision: stored.revision,
            state: stored.state.clone(),
            blocked: stored
                .members
                .iter()
                .map(|member| (member.blocked, member.poison))
                .collect(),
        }
    }
}

/// One context as last read.
#[derive(Default)]
struct Watched {
    /// The groups whose rows it has, and those rows in the same order; none while they
    /// cannot be read.
    groups: Vec<usize>,
    rows: RefCell<Vec<Stored>>,
    /// The groups fed by its events.
    feeds: Vec<usize>,
    /// The last position an append has taken, and where the events ended when last read
    /// behind the append fence.
    taken: Cell<i64>,
    head: Cell<Option<i64>>,
    /// The head that `recent` was last read up to, whatever came of it.
    scanned: Cell<Option<i64>>,
    recent: RefCell<Option<Recent>>,
    /// Told when the head, or what came before it, is to be read again.
    moved: Notify,
    /// An event was stored since the head was last read, as somebody has told.
    told: Cell<bool>,
    /// Since when its appends have kept every fenced read waiting in vain. Meanwhile the
    /// head it had holds.
    crowded: Cell<Option<Instant>>,
    /// How many times `FIRST_PATIENCE` has been doubled.
    doubled: Cell<u32>,
    /// How often its rows were asked for, whatever came of it.
    looks: Cell<u64>,
    /// Why the last read of its rows, or of its head, failed.
    silent: RefCell<Option<Failure>>,
    headless: RefCell<Option<Failure>>,
}

impl Watched {
    /// The fenced read waits for appends under way, so a quiet source is never asked.
    fn behind(&self) -> bool {
        !self.feeds.is_empty()
            && (self.told.get()
                || self.headless.borrow().is_some()
                || self.crowded.get().is_some()
                || self.head.get().is_none_or(|head| head < self.taken.get()))
    }

    /// Which events lie before its head is still to be read.
    fn unscanned(&self) -> bool {
        self.head.get() != self.scanned.get()
    }

    fn patience(&self) -> Duration {
        (FIRST_PATIENCE * 2_u32.pow(self.doubled.get())).min(LONGEST_PATIENCE)
    }

    fn unread(&self) -> bool {
        self.silent.borrow().is_some() || self.headless.borrow().is_some()
    }
}

struct Schedule<'a, S, H> {
    groups: &'a [Scheduled],
    gates: &'a [&'a Gate],
    store: &'a S,
    host: &'a H,
    poll: Duration,
    began: Instant,
    tracks: Vec<RefCell<Track>>,
    contexts: BTreeMap<&'static str, Watched>,
    /// The groups that wait for their turn, by place.
    queue: RefCell<BTreeSet<(u64, usize)>>,
    queued: Notify,
    /// Which groups may have the second turn.
    may: Beside,
    /// The groups that have the first turn and the second.
    turning: Cell<Option<usize>>,
    second: Cell<Option<usize>>,
    /// Told when the second turn may have become possible for a group.
    beside: Notify,
    /// Counts the places given and the turns begun, so that they can be told apart in time.
    clock: Cell<u64>,
    /// How much longer the turns that groups had out of their place have taken than those
    /// that the others have had since.
    lent: Cell<Duration>,
    /// The groups that only their checkpoints keep from resting, as they came: a source that
    /// goes on all the time must not have some moved again before others are for the first time.
    ignoring: RefCell<VecDeque<usize>>,
    ignored: Notify,
    stopping: Cell<bool>,
    /// The control plane did not answer when a group's lease was last asked for.
    uncontrolled: Cell<bool>,
}

impl<'a, S: Store, H: Host> Schedule<'a, S, H> {
    fn new(
        groups: &'a [Scheduled],
        gates: &'a [&'a Gate],
        store: &'a S,
        host: &'a H,
        poll: Duration,
        may: Beside,
    ) -> Self {
        assert_eq!(groups.len(), gates.len(), "one gate for each group");
        let mut contexts: BTreeMap<&'static str, Watched> = BTreeMap::new();
        for (i, Scheduled { group, .. }) in groups.iter().enumerate() {
            contexts.entry(group.context).or_default().groups.push(i);
            for member in &group.members {
                let feeds = &mut contexts.entry(member.source).or_default().feeds;
                if feeds.last() != Some(&i) {
                    feeds.push(i);
                }
            }
        }
        Self {
            groups,
            gates,
            store,
            host,
            poll: poll.max(Duration::from_millis(1)),
            began: Instant::now(),
            tracks: groups.iter().map(|_| RefCell::default()).collect(),
            contexts,
            queue: RefCell::default(),
            queued: Notify::new(),
            may,
            turning: Cell::new(None),
            second: Cell::new(None),
            beside: Notify::new(),
            clock: Cell::new(0),
            lent: Cell::default(),
            ignoring: RefCell::default(),
            ignored: Notify::new(),
            stopping: Cell::new(false),
            uncontrolled: Cell::new(false),
        }
    }

    async fn run(&self, stop: impl Future<Output = ()>) {
        let stopping = async {
            stop.await;
            self.stopping.set(true);
            self.queued.notify_one();
            self.beside.notify_one();
            self.ignored.notify_one();
            std::future::pending::<()>().await;
        };
        tokio::select! {
            // First, so that nothing starts in the moment it is told to stop.
            biased;
            () = stopping => {}
            _ = async { tokio::join!(self.turns(), self.second_turns(), self.moves()) } => {}
            () = self.looks() => {}
        }
        for (_, i) in self.queue.take() {
            self.host.over(i, false);
        }
        // Whoever continues an unfinished recovery starts from what is stored.
        for gate in self.gates {
            gate.recovering.set(false);
        }
    }

    async fn turns(&self) {
        while !self.stopping.get() {
            let Some((i, lent)) = self.next() else {
                self.queued.notified().await;
                continue;
            };
            self.turning.set(Some(i));
            self.beside.notify_one();
            let began = Instant::now();
            let ended = self.turn(i, false).await;
            let waits = matches!(ended, Ended::Contended { .. });
            let (before, took) = (self.lent.get(), began.elapsed());
            self.lent.set(match lent {
                true if !waits => before + took,
                true => before,
                false => before.saturating_sub(took),
            });
            self.turning.set(None);
            self.over(i, ended, took);
        }
    }

    /// The turns beside those: one at a time too. What is not for it has the first one.
    async fn second_turns(&self) {
        while !self.stopping.get() {
            let Some(i) = self.next_beside() else {
                self.beside.notified().await;
                continue;
            };
            self.second.set(Some(i));
            let began = Instant::now();
            let ended = self.turn(i, true).await;
            self.second.set(None);
            self.over(i, ended, began.elapsed());
            // Whoever waited for a database of this one can have the first turn now.
            self.queued.notify_one();
        }
    }

    fn over(&self, i: usize, ended: Ended, took: Duration) {
        self.host.over(i, matches!(ended, Ended::Contended { .. }));
        let mut track = self.tracks[i].borrow_mut();
        let poll_ms = u64::try_from(self.poll.as_millis()).unwrap_or(u64::MAX);
        let wait = track.pace.after(ended, poll_ms, random);
        if !matches!(ended, Ended::Contended { .. }) {
            track.wants = None;
        }
        track.due = Some(Instant::now() + Duration::from_millis(wait));
        track.quiet = ended == Ended::Quiet && track.held_open.is_none();
        track.queued = false;
        if matches!(ended, Ended::Moved) {
            track.slow = took >= LONG_TURN;
        }
        track.work = match wait {
            0 => self.ahead(i).into(),
            _ => Work::None,
        };
        // An event that still waits after an early turn may wait for something else, so the
        // next turn is due as usual, however often the checkpoints move until then.
        if std::mem::take(&mut track.early) || !matches!(ended, Ended::Waits) {
            track.waited = None;
        }
        if wait == 0 {
            self.enqueue(i, &mut track);
        }
        if track.waited.is_some() || track.ends_rest() {
            drop(track);
            // What the event waits for may have been done during the turn, or the turn began
            // before the event that was told of had been read.
            self.consider(i);
        }
        self.beside.notify_one();
    }

    /// Takes the group whose turn it is out of the queue, and whether it has it out of its
    /// place.
    fn next(&self) -> Option<(usize, bool)> {
        let mut queue = self.queue.borrow_mut();
        let lowest = *queue.first()?;
        let arrivals = queue
            .iter()
            .map(|(_, i)| self.tracks[*i].borrow().arrived.1);
        let oldest = arrivals.min()?;
        // Whoever goes ahead of its place does so once for all that wait: one with many pages
        // or steps before it is done would otherwise keep the others from having a turn.
        let may_go =
            |at: &(u64, usize)| *at == lowest || self.tracks[at.1].borrow().turned < oldest;
        let mut firsts = queue
            .iter()
            .filter(|at| self.goes_first(at.1) && may_go(at));
        let mut next = firsts.next().copied().unwrap_or(lowest);
        for _ in 0..queue.len() {
            let mut earlier = queue.iter().filter(|at| self.awaits(next.1, at.1));
            match earlier.find(|at| may_go(at)) {
                Some(earlier) => next = *earlier,
                None => break,
            }
        }
        // After a start all owe a pass, which takes them a minute or so. Whoever has work
        // meanwhile need not wait for the end of that, but gets no more of the time than they.
        let work = |i: usize| self.tracks[i].borrow().work;
        let mut lent = None;
        if work(next.1) == Work::None && self.lent.get().is_zero() {
            let ready = |i: usize| {
                work(i) != Work::None
                    && self.tracks[i].borrow().recovering.is_none()
                    && !queue.iter().any(|at| self.awaits(i, at.1))
            };
            let ready = queue.iter().filter(|at| ready(at.1));
            lent = ready.min_by_key(|at| (Reverse(work(at.1)), **at)).copied();
        }
        let mut next = lent.unwrap_or(next);
        // While a long pass has the second turn, one that needs its databases would keep this
        // turn idle until the end of it. Whoever does not goes ahead, and does so once for all
        // that wait for anything else. Those that wait for the long pass alone lose little by
        // it: no second turn that begins later passes them for their databases, but for an
        // event's within `EXTRA_WAIT`. One that can only have the first turn may also wait for
        // the pass that went ahead to end.
        // Until there is one, it keeps its place in the line, which no second turn passes.
        if self.may == Beside::Any
            && let Some(second) = self.second.get()
            && let Some(running) = self.groups[second].share.as_ref()
            && let Some(share) = self.groups[next.1].share.as_ref()
            && !share.beside(running)
        {
            let kept = |i: usize| {
                let share = self.groups[i].share.as_ref();
                share.is_some_and(|share| !share.apart(running))
            };
            let others = queue.iter().filter(|(_, i)| !kept(*i));
            let oldest = others.map(|(_, i)| self.tracks[*i].borrow().arrived.1);
            let oldest = oldest.min()?;
            let may =
                |at: &(u64, usize)| self.passes(at.1) && self.tracks[at.1].borrow().turned < oldest;
            (next, lent) = (self.first_beside(&queue, running, may)?, None);
        }
        queue.remove(&next);
        self.tracks[next.1].borrow_mut().turned = self.count();
        Some((next.1, lent.is_some()))
    }

    /// Takes out of the queue the group that may have a turn beside the first one. One with
    /// much to do has it only while none with little to do could.
    fn next_beside(&self) -> Option<usize> {
        let mut queue = self.queue.borrow_mut();
        let first = self.groups[self.turning.get()?].share.as_ref()?;
        let next = self
            .first_beside(&queue, first, |at| self.is_small(at.1))
            .or_else(|| {
                let any = self.may == Beside::Any;
                any.then(|| self.first_beside(&queue, first, |at| self.passes(at.1)))?
            })?;
        queue.remove(&next);
        self.tracks[next.1].borrow_mut().turned = self.count();
        Some(next.1)
    }

    /// The first in line that `may` and that can pass beside the one that runs, whose
    /// databases none before it needs. One that has to wait for a database so keeps those
    /// behind it from it, and the order in which the groups come to a database is that of
    /// the line.
    fn first_beside(
        &self,
        queue: &BTreeSet<(u64, usize)>,
        running: &Share,
        may: impl Fn(&(u64, usize)) -> bool,
    ) -> Option<(u64, usize)> {
        let (firsts, others): (Vec<_>, Vec<_>) =
            queue.iter().copied().partition(|at| self.goes_first(at.1));
        let mut before = vec![running];
        for at in firsts.into_iter().chain(others) {
            // Which databases one that needs the host to itself uses is not known.
            let share = self.groups[at.1].share.as_ref()?;
            let waits = queue.iter().any(|other| self.awaits(at.1, other.1));
            if before.iter().all(|other| share.apart(other))
                && share.beside(running)
                && !waits
                && may(&at)
            {
                return Some(at);
            }
            before.push(share);
        }
        None
    }

    /// Whether the group goes before those that have nothing to handle, or not for sure.
    fn goes_first(&self, i: usize) -> bool {
        let track = self.tracks[i].borrow();
        track.work == Work::Event || track.since.is_some_and(|at| at.elapsed() >= EXTRA_WAIT)
    }

    /// Whether `by` waits for a checkpoint of `i`: until that has moved it finds it where it was.
    fn awaits(&self, by: usize, i: usize) -> bool {
        let awaits = self.groups[by].group.awaits;
        let mut members = self.groups[i].group.members.iter();
        i != by && members.any(|member| awaits.contains(&member.checkpoint))
    }

    /// Whether the group's turn is a pass with less than a page to read, as far as is known.
    fn is_small(&self, i: usize) -> bool {
        !self.tracks[i].borrow().slow && self.behind_by(i).is_some_and(|events| events < PAGE)
    }

    /// Whether the group's turn is a pass, as far as is known. One that fails, or is to be
    /// rebuilt, or whose databases do not answer has the first turn.
    fn passes(&self, i: usize) -> bool {
        self.behind_by(i).is_some()
    }

    /// How many positions the group's pass has before it. None where its turn may be anything
    /// else than a pass that applies them.
    fn behind_by(&self, i: usize) -> Option<i64> {
        let track = self.tracks[i].borrow();
        let group = &self.groups[i].group;
        if track.failing
            || track.recovering.is_some()
            || track.held_open.is_some()
            || self.host.refuses(i).is_some()
            || self.unread(group).is_some()
        {
            return None;
        }
        let at = &self.contexts[group.context];
        let place = at.groups.iter().position(|group| *group == i)?;
        let rows = at.rows.borrow();
        let (stored, heads) = (rows.get(place)?, self.known_heads(group)?);
        let members = stored.members.iter().zip(&heads);
        let behind = members.map(|(member, head)| (head - member.position.unwrap_or(0)).max(0));
        matches!(stored.standing(group), Standing::Serving { .. }).then(|| behind.sum())
    }

    fn count(&self) -> u64 {
        self.clock.set(self.clock.get() + 1);
        self.clock.get()
    }

    /// Brings the checkpoints forward of groups that handle none of the events they have
    /// not read, beside the turns of those that do. A pass would do nothing else, so these
    /// take no turn.
    async fn moves(&self) {
        while !self.stopping.get() {
            let Some(i) = self.next_to_move() else {
                self.ignored.notified().await;
                continue;
            };
            // What was read since it came here may call for something else.
            let rows = self.to_move(i, &self.tracks[i].borrow());
            let moved = match rows {
                Some((before, to)) => self.move_on(i, before, &to).await,
                None => {
                    self.tracks[i].borrow_mut().queued = false;
                    self.consider(i);
                    continue;
                }
            };
            let mut track = self.tracks[i].borrow_mut();
            track.queued = false;
            match moved {
                Some(Advance::Moved { .. }) => {
                    // An event it handles may have come meanwhile.
                    drop(track);
                    self.consider(i);
                }
                // Another worker has it, and may do the same.
                Some(Advance::Contended) => {
                    track.due = Some(Instant::now() + self.poll);
                    track.quiet = false;
                }
                Some(Advance::Refused) | None => self.enqueue(i, &mut track),
            }
        }
    }

    /// Takes out of their line the first of the groups that wait to be moved. Those for which
    /// it is still being read what lies ahead keep their places until it has been.
    fn next_to_move(&self) -> Option<usize> {
        let mut ignoring = self.ignoring.borrow_mut();
        let known = |i: &usize| !self.unscanned(&self.groups[*i].group);
        let first = ignoring.iter().position(known)?;
        ignoring.remove(first)
    }

    /// None when it failed: the group's own turn finds out why.
    async fn move_on(&self, i: usize, before: Stored, to: &[i64]) -> Option<Advance> {
        // The worker's own pass of the group is under way.
        let Ok(_turn) = self.gates[i].turn.try_lock() else {
            return Some(Advance::Contended);
        };
        let group = &self.groups[i].group;
        let mut after = before.clone();
        for (member, to) in after.members.iter_mut().zip(to) {
            member.position = Some(*to);
            member.marker = Some(*to);
        }
        let status = self.status(i, &after);
        let advanced = self.store.advance(group, &before, &after, &status).await;
        let Ok(Advance::Moved { token }) = advanced else {
            // One that failed may have moved the rows all the same.
            self.tracks[i].borrow_mut().unready |= advanced.is_err();
            return advanced.ok();
        };
        self.keep(i, &after);
        self.tracks[i].borrow_mut().seen.outranks(token);
        self.completed(i, &after);
        if let Err(failure) = self.make_ready(i, &after, &before).await {
            self.fail(i, Stage::Readiness, failure);
        }
        advanced.ok()
    }

    /// Takes these for the group's rows until its context is looked at again, and asks those
    /// again whose event may have waited for them.
    fn keep(&self, i: usize, stored: &Stored) {
        let at = &self.contexts[self.groups[i].group.context];
        let place = at.groups.iter().position(|group| *group == i);
        let mut rows = at.rows.borrow_mut();
        if let Some(row) = place.and_then(|place| rows.get_mut(place)) {
            row.clone_from(stored);
        }
        drop(rows);
        self.consider_waiting(i);
    }

    /// Considers those that wait for the group's checkpoints, whose event may go on now.
    fn consider_waiting(&self, i: usize) {
        for by in (0..self.groups.len()).filter(|by| self.awaits(*by, i)) {
            if self.tracks[by].borrow().waited.is_some() {
                self.consider(by);
            }
        }
    }

    /// Where a checkpoint of the group is, as last read.
    fn position(&self, i: usize, member: usize) -> Option<i64> {
        let at = &self.contexts[self.groups[i].group.context];
        let place = at.groups.iter().position(|group| *group == i)?;
        let rows = at.rows.borrow();
        let member = rows.get(place)?.members.get(member)?;
        Some(member.position.unwrap_or(0))
    }

    /// The checkpoints of this host's other groups that the group's handlers ask for.
    fn awaited(&self, i: usize) -> Vec<Awaited> {
        let awaits = self.groups[i].group.awaits;
        let others = (0..self.groups.len()).filter(|other| self.awaits(i, *other));
        let members = others.flat_map(|other| {
            let members = self.groups[other].group.members.iter().enumerate();
            members.map(move |(at, member)| (other, at, member))
        });
        members
            .filter(|(.., member)| awaits.contains(&member.checkpoint))
            .map(|(other, at, member)| (member.source, self.position(other, at)))
            .collect()
    }

    /// Whether the event that waited in the group's last turn may be applied now: a checkpoint
    /// it awaits has moved since, past where the group itself is in that source. Only then, so
    /// that no turn is taken for one that has not moved or is still behind the event.
    fn waited_enough(&self, i: usize, track: &Track) -> bool {
        let Some(waited) = &track.waited else {
            return false;
        };
        let members = &self.groups[i].group.members;
        let own = |source: &str| {
            let of_source = (0..members.len()).filter(|at| members[*at].source == source);
            of_source.filter_map(|at| self.position(i, at)).min()
        };
        let mut awaited = self.awaited(i).into_iter().zip(waited);
        awaited.any(|((source, now), (_, was))| was.is_some() && now > *was && now > own(source))
    }

    /// The group has something to do. How long it has is counted from when it began to, or from
    /// when another worker last moved its checkpoints.
    fn wants(&self, i: usize, track: &mut Track) {
        let members = 0..self.groups[i].group.members.len();
        let at: Option<i64> = members.map(|member| self.position(i, member)).sum();
        let same = |was: Option<i64>| at.is_none() || at == was;
        if !track.wants.is_some_and(|(_, was)| same(was)) {
            track.wants = Some((Instant::now(), at));
        }
    }

    /// The longest that a group with something to do has gone without a turn. One that failed
    /// or waits for another projection is not among them until it is queued again, nor is one
    /// whose database does not answer or refuses the host: each of those is told by itself.
    fn waited(&self) -> Duration {
        let waits = (0..self.groups.len()).filter_map(|i| {
            let (since, _) = self.tracks[i].borrow().wants?;
            let may =
                self.unread(&self.groups[i].group).is_none() && self.host.refuses(i).is_none();
            may.then(|| since.elapsed())
        });
        waits.max().unwrap_or_default()
    }

    fn enqueue(&self, i: usize, track: &mut Track) {
        self.wants(i, track);
        track.queued = true;
        track.since = Some(Instant::now());
        let place = self.host.due(i);
        if track.arrived.0 != place {
            track.arrived = (place, self.count());
        }
        self.queue.borrow_mut().insert((place, i));
        self.queued.notify_one();
        self.beside.notify_one();
    }

    /// Never ends by itself.
    async fn looks(&self) {
        let watching = join_all(self.contexts.iter().map(|(name, at)| self.watch(name, at)));
        let sources = self.contexts.iter().filter(|(_, at)| !at.feeds.is_empty());
        let following = join_all(sources.map(|(name, at)| self.follow(name, at)));
        tokio::join!(watching, following, self.tell_looked());
    }

    /// Tells once every context has been looked at again, first as soon as each has once.
    async fn tell_looked(&self) {
        let looks = || self.contexts.values().map(|at| at.looks.get());
        let mut told: Vec<u64> = looks().map(|_| 0).collect();
        loop {
            while looks().zip(&told).any(|(now, told)| now == *told) {
                sleep(LOOK_INTERVAL).await;
            }
            self.host.report(Event::Looked {
                waited: self.waited(),
            });
            told = looks().collect();
            sleep(LOOKED_INTERVAL).await;
        }
    }

    /// Reads one context's rows again and again, and queues each group whose rows or
    /// sources call for a turn.
    async fn watch(&self, name: &'static str, at: &Watched) {
        let groups: Vec<&Group> = at.groups.iter().map(|i| &self.groups[*i].group).collect();
        loop {
            let next = Instant::now() + self.poll.max(LOOK_INTERVAL);
            let next = match self.store.tick(name, &groups).await {
                Ok(rows) => {
                    at.taken.set(rows.taken);
                    at.rows.replace(rows.groups);
                    self.found(&at.silent, at, None);
                    if at.behind() {
                        at.moved.notify_one();
                    }
                    next
                }
                Err(failure) => {
                    at.rows.take();
                    self.found(&at.silent, at, Some(failure));
                    Instant::now() + PAUSE
                }
            };
            for (i, stored) in at.groups.iter().zip(at.rows.borrow().iter()) {
                let mut track = self.tracks[*i].borrow_mut();
                let told = track.told.as_ref();
                // Another worker may have moved it. A look that began before a turn here ended
                // may bring older rows than that turn has told of.
                if told.is_some_and(|told| *told != Health::of(stored) || track.went_on(stored)) {
                    self.tell(*i, &mut track, stored);
                }
            }
            for i in &at.groups {
                self.consider(*i);
                // Of any context, which may have been looked at before this one.
                self.consider_waiting(*i);
            }
            at.looks.set(at.looks.get() + 1);
            sleep_until(next).await;
        }
    }

    /// Reads a source's fenced head once its sequence has gone past the last one, beside
    /// the reads of its rows: it can wait as long as an append takes.
    async fn follow(&self, name: &'static str, at: &Watched) {
        let mut early = Instant::now();
        loop {
            at.moved.notified().await;
            if at.told.get() {
                sleep_until(early).await;
            }
            while at.behind() || at.unscanned() {
                let began = Instant::now();
                let (told, read) = match at.behind() {
                    true => (at.told.replace(false), self.read_head(name).await),
                    false => (false, Ok(())),
                };
                let rest = (began.elapsed() * EARLY_REST).clamp(EARLY_INTERVAL, LOOK_INTERVAL);
                early = Instant::now() + rest;
                if at.unscanned() {
                    self.scan(name, at).await;
                }
                for i in &at.feeds {
                    if told {
                        // To move a checkpoint past events that nobody handles can wait for the
                        // next look, or every such read would bring a write for each group.
                        if matches!(self.ahead(*i), Ahead::Ignored(_)) {
                            continue;
                        }
                        self.tracks[*i].borrow_mut().told_of = true;
                    }
                    self.consider(*i);
                }
                match (read, at.crowded.get()) {
                    (Err(_), _) => sleep(PAUSE).await,
                    // Whoever else needs the connection, or the pool's only one, has it.
                    (Ok(()), Some(_)) => sleep(at.patience()).await,
                    (Ok(()), None) => break,
                }
            }
        }
    }

    /// Has the sources read at once that it is told of. Never ends by itself.
    async fn told(&self, looks: &Looks) {
        loop {
            looks.told.notified().await;
            for source in looks.asked.take() {
                if let Some(at) = self.contexts.get(source.as_str()) {
                    at.told.set(!at.feeds.is_empty());
                    at.moved.notify_one();
                }
            }
        }
    }

    /// Reads which events lie between the checkpoints of the source's groups and its head.
    /// Where that fails, and for a group too far behind, a turn finds out.
    async fn scan(&self, source: &'static str, at: &Watched) {
        let Some(head) = at.head.get() else {
            return;
        };
        let positions = at.feeds.iter().filter_map(|i| {
            let group = &self.groups[*i].group;
            let context = &self.contexts[group.context];
            let place = context.groups.iter().position(|group| group == i)?;
            let rows = context.rows.borrow();
            let members = group.members.iter().zip(&rows.get(place)?.members);
            let of_source = members.filter(|(member, _)| member.source == source);
            Recent::from(head, of_source.filter_map(|(_, stored)| stored.position))
        });
        let recent = match positions.min() {
            Some(after) => self.store.recent(source, after, head).await.ok(),
            None => None,
        };
        at.recent.replace(recent);
        at.scanned.set(Some(head));
        self.ignored.notify_one();
    }

    /// Reads where a source ends. What was known holds while its appends leave no gap.
    async fn read_head(&self, source: &'static str) -> Result<(), Failure> {
        let at = &self.contexts[source];
        let patience = at.patience();
        let failure = match self.store.head(source, patience).await {
            Ok(Some(head)) => {
                at.crowded.set(None);
                at.doubled.set(at.doubled.get().saturating_sub(1));
                at.head.set(at.head.get().max(Some(head)));
                if at.unscanned() {
                    at.moved.notify_one();
                }
                None
            }
            Ok(None) => {
                let since = at.crowded.get().unwrap_or_else(Instant::now);
                at.crowded.set(Some(since));
                if patience < LONGEST_PATIENCE {
                    at.doubled.set(at.doubled.get() + 1);
                }
                (since.elapsed() >= APPENDS_LIMIT).then(|| Cause::Deadline.into())
            }
            Err(failure) => Some(failure),
        };
        self.found(&at.headless, at, failure.clone());
        failure.map_or(Ok(()), Err)
    }

    /// Keeps whether one of a context's reads failed, and tells when that changes.
    fn found(&self, kept: &RefCell<Option<Failure>>, at: &Watched, failure: Option<Failure>) {
        let unread = at.unread();
        let answers = failure.is_none();
        let failed = kept.replace(failure).is_some();
        if failed && answers {
            // What failed because of it has not been tried since.
            self.try_again(at.groups.iter().chain(&at.feeds).copied());
        }
        if at.unread() != unread {
            let unread = self.contexts.iter().filter(|(_, at)| at.unread());
            self.host.report(Event::Unread {
                contexts: unread.map(|(name, _)| *name).collect(),
            });
        }
    }

    /// Lets these have their turns as if they had not failed, but for those that something
    /// else holds up.
    fn try_again(&self, groups: impl Iterator<Item = usize>) {
        for i in groups {
            let mut track = self.tracks[i].borrow_mut();
            if !track.queued && self.unread(&self.groups[i].group).is_none() {
                track.pace = Pace::default();
                track.due = None;
            }
        }
    }

    /// Whether another worker has the group. Every pass needs the control plane, so once it
    /// answers again the groups that failed meanwhile need not wait out their backoff.
    async fn lease_held(&self, group: &Group) -> Result<bool, Failure> {
        let held = self.store.lease_held(group).await;
        self.controlled(held.is_ok());
        held
    }

    fn controlled(&self, answers: bool) {
        if self.uncontrolled.replace(!answers) && answers {
            let failing = |i: &usize| self.tracks[*i].borrow().failing;
            self.try_again((0..self.groups.len()).filter(failing));
        }
    }

    /// Why the rows of a context the group uses cannot be read, if so.
    fn silent(&self, group: &Group) -> Option<Failure> {
        let sources = group.members.iter().map(|member| member.source);
        let mut used = [group.context].into_iter().chain(sources);
        used.find_map(|name| self.contexts[name].silent.borrow().clone())
    }

    /// The same, or why it is not known where one of its sources ends.
    fn unread(&self, group: &Group) -> Option<Failure> {
        self.silent(group).or_else(|| {
            let mut sources = group.members.iter().map(|member| member.source);
            sources.find_map(|name| self.contexts[name].headless.borrow().clone())
        })
    }

    /// Whether a source has gone past where it was last known to end.
    fn behind(&self, group: &Group) -> bool {
        let mut sources = group.members.iter().map(|member| member.source);
        sources.any(|name| self.contexts[name].behind())
    }

    /// Whether it is still to be read which events one of its sources took last.
    fn unscanned(&self, group: &Group) -> bool {
        let mut sources = group.members.iter().map(|member| member.source);
        sources.any(|name| self.contexts[name].unscanned())
    }

    /// Queues a group whose rows or sources call for a turn. One that cannot be read has
    /// its turn too, which only says why.
    fn consider(&self, i: usize) {
        let group = &self.groups[i].group;
        let mut track = self.tracks[i].borrow_mut();
        let track = &mut *track;
        if track.queued {
            track.work = track.work.max(self.ahead(i).into());
            let waits = self.ignoring.borrow().contains(&i);
            if !waits {
                self.wants(i, track);
            }
            if !waits || self.unscanned(group) || self.to_move(i, track).is_some() {
                return;
            }
            // Something has come that a move does not see to.
            self.ignoring.borrow_mut().retain(|other| *other != i);
            track.queued = false;
        }
        if track.refused && self.host.refuses(i).is_none() {
            // What failed because of it has not been tried since.
            track.refused = false;
            track.pace = Pace::default();
            track.due = None;
        }
        let early = track.due.is_some_and(|due| Instant::now() < due);
        if early && !track.ends_rest() && !self.waited_enough(i, track) {
            return;
        }
        if self.unread(group).is_none() {
            let at = &self.contexts[group.context];
            let place = at.groups.iter().position(|group| *group == i);
            let rows = at.rows.borrow();
            let stored = place.and_then(|place| rows.get(place));
            // Its first reads are under way.
            let (Some(stored), Some(heads)) = (stored, self.known_heads(group)) else {
                return;
            };
            if self.rests(i, track, stored, &heads) {
                track.wants = None;
                if !self.behind(group) && std::mem::take(&mut track.failing) {
                    // Another worker's pass has brought the group forward.
                    track.pace = Pace::default();
                    self.host.report(Event::Completed { group: i });
                }
                return;
            }
            if self.unscanned(group) {
                return;
            }
            track.work = self.ahead(i).into();
            if self.to_move(i, track).is_some() {
                track.queued = true;
                track.wants = None;
                self.ignoring.borrow_mut().push_back(i);
                self.ignored.notify_one();
                return;
            }
        }
        // Not one that an event brings that was told of: that may turn out to wait.
        track.early = early && !track.ends_rest();
        self.enqueue(i, track);
    }

    /// Whether an event the group handles lies past its checkpoints, as last looked at.
    fn ahead(&self, i: usize) -> Ahead {
        let group = &self.groups[i].group;
        let at = &self.contexts[group.context];
        let place = at.groups.iter().position(|group| *group == i);
        let rows = at.rows.borrow();
        let stored = place.and_then(|place| rows.get(place));
        let (Some(stored), Some(heads)) = (stored, self.known_heads(group)) else {
            return Ahead::Unknown;
        };
        let sources = group.members.iter().map(|member| member.source);
        let recent: Vec<_> = sources
            .map(|name| self.contexts[name].recent.borrow())
            .collect();
        let read = heads.iter().zip(&recent);
        let members = group.members.iter().zip(&stored.members).zip(read);
        ahead(members.map(|((member, stored), (head, recent))| Reading {
            types: member.event_types,
            position: stored.position.unwrap_or(0),
            head: *head,
            recent: recent.as_ref(),
        }))
    }

    /// The group's rows as last read and where its checkpoints may go from there, if to move
    /// them is all that it needs.
    fn to_move(&self, i: usize, track: &Track) -> Option<(Stored, Vec<i64>)> {
        let Ahead::Ignored(to) = self.ahead(i) else {
            return None;
        };
        let group = &self.groups[i].group;
        let at = &self.contexts[group.context];
        let place = at.groups.iter().position(|group| *group == i)?;
        let rows = at.rows.borrow();
        let stored = rows.get(place)?;
        let heads = self.known_heads(group)?;
        let may = self.may_move(i, track, stored, &heads);
        may.then(|| (stored.clone(), to))
    }

    /// Whether the group's checkpoints are all that a pass would see to. One that failed,
    /// that another worker or a crash left in any other state, or whose own sessions have
    /// not been tried for a while has its turn.
    fn may_move(&self, i: usize, track: &Track, stored: &Stored, heads: &[i64]) -> bool {
        let group = &self.groups[i].group;
        let mut members = stored.members.iter().zip(heads);
        !track.failing
            && track.recovering.is_none()
            && track.held_open.is_none()
            && self.host.refuses(i).is_none()
            && !pass_due(track.rests_until)
            && matches!(stored.standing(group), Standing::Serving { .. })
            && stored.members.iter().all(StoredMember::sound)
            && members.any(|(member, head)| member.position < Some(*head))
    }

    fn rests(&self, i: usize, track: &mut Track, stored: &Stored, heads: &[i64]) -> bool {
        let group = &self.groups[i].group;
        if track.recovering.is_some() {
            return false;
        }
        if let Some(held) = &track.held_open {
            // Another step could complete the rebuild only once something has changed.
            return held.stored == *stored
                && held.stored.held_open(group, heads).is_some()
                && ms_since(held.at) < IDLE_PASS_INTERVAL_MS;
        }
        !track.unready
            && !stored.members.iter().any(|m| m.zero_marker_missing())
            && track
                .seen
                .next(group, stored, heads, pass_due(track.rests_until))
                == Next::Rest
    }

    fn known_heads(&self, group: &Group) -> Option<Vec<i64>> {
        let sources = group.members.iter().map(|member| member.source);
        sources.map(|name| self.contexts[name].head.get()).collect()
    }

    /// Each member's source head, read now unless its appends left no gap lately: a turn must
    /// not wait for them.
    async fn fresh_heads(&self, group: &Group) -> Result<Vec<i64>, Failure> {
        for (i, member) in group.members.iter().enumerate() {
            let source = member.source;
            let read = group.members[..i].iter().any(|m| m.source == source);
            if !read && self.contexts[source].doubled.get() == 0 {
                self.read_head(source).await?;
            }
        }
        self.known_heads(group).ok_or(Cause::Deadline.into())
    }

    fn status(&self, i: usize, stored: &Stored) -> Value {
        let Scheduled {
            group, template, ..
        } = &self.groups[i];
        let sources = group.members.iter().map(|member| member.source);
        let heads: Vec<i64> = sources
            .map(|name| self.contexts[name].head.get().unwrap_or(0))
            .collect();
        template.fill(group, stored, &heads, OffsetDateTime::now_utc())
    }

    /// The group's rows as last looked at: one that fails can still have moved, and only its
    /// status says so.
    fn tell_positions(&self, i: usize) {
        let at = &self.contexts[self.groups[i].group.context];
        let place = at.groups.iter().position(|group| *group == i);
        let rows = at.rows.borrow();
        if let Some(stored) = place.and_then(|place| rows.get(place)) {
            self.tell(i, &mut self.tracks[i].borrow_mut(), stored);
        }
    }

    fn tell(&self, i: usize, track: &mut Track, stored: &Stored) -> Value {
        let status = self.status(i, stored);
        track.told = Some(Health::of(stored));
        track.told_to = stored
            .members
            .iter()
            .map(|member| member.position)
            .collect();
        self.host.report(Event::Status {
            group: i,
            status: status.clone(),
        });
        status
    }

    fn fail(&self, i: usize, stage: Stage, failure: Failure) -> Ended {
        self.tell_positions(i);
        self.tracks[i].borrow_mut().failing = true;
        let waits = failure.cause == Cause::Waiting;
        self.host.report(Event::Failed {
            group: i,
            stage,
            failure,
        });
        if waits { Ended::Waits } else { Ended::Failed }
    }

    /// One turn of a group: a pass with the reads around it, or one step of its recovery.
    /// `beside`: another has the first turn meanwhile.
    async fn turn(&self, i: usize, beside: bool) -> Ended {
        // The worker's own pass of the group is under way; its rows show what is left.
        let Ok(_turn) = self.gates[i].turn.try_lock() else {
            return Ended::Contended { recovering: false };
        };
        let group = &self.groups[i].group;
        self.tracks[i].borrow_mut().told_of = false;
        self.tracks[i].borrow_mut().waited = Some(self.awaited(i));
        // Asking a context that does not answer again would keep every other group waiting.
        if self.tracks[i].borrow().recovering.is_some() {
            return match self.silent(group) {
                Some(_) => self.recovery_ended(i, Recovery::Failed(UNREAD)),
                None => self.recover(i).await,
            };
        }
        let refused = self.host.refuses(i);
        self.tracks[i].borrow_mut().refused = refused.is_some();
        let passed = match self.unread(group).or(refused.map(Failure::from)) {
            Some(failure) => Err((Stage::Before, failure)),
            None => self.pass(i, beside).await,
        };
        match passed {
            Ok(ended) => ended,
            Err((stage, failure)) => self.fail(i, stage, failure),
        }
    }

    async fn pass(&self, i: usize, beside: bool) -> Result<Ended, (Stage, Failure)> {
        let group = &self.groups[i].group;
        let at = |stage: Stage| move |failure: Failure| (stage, failure);
        let before = self.store.stored(group).await.map_err(at(Stage::Before))?;
        let heads = match self.known_heads(group) {
            Some(heads) => heads,
            None => self.fresh_heads(group).await.map_err(at(Stage::Before))?,
        };
        let next = {
            let mut track = self.tracks[i].borrow_mut();
            let due = pass_due(track.rests_until);
            track.seen.next(group, &before, &heads, due)
        };
        match next {
            Next::Refuse => return Err((Stage::Before, Cause::Refused.into())),
            Next::Recover => {
                return Ok(match self.fresh_heads(group).await {
                    Ok(heads) => {
                        self.tracks[i].borrow_mut().recovering = Some(Recovering {
                            steps: Steps::default(),
                            heads,
                            told: false,
                        });
                        self.gates[i].recovering.set(true);
                        match beside {
                            // Its steps are for the first turn.
                            true => Ended::Continues,
                            false => self.recover(i).await,
                        }
                    }
                    Err(_) => self.recovery_ended(i, Recovery::Failed(UNREAD)),
                });
            }
            Next::Pass | Next::Rest => {}
        }
        for (member, stored) in before.members.iter().enumerate() {
            if stored.zero_marker_missing() {
                self.store
                    .restore_zero_marker(group, member)
                    .await
                    .map_err(at(Stage::Before))?;
            }
        }
        if next == Next::Rest {
            if self.tracks[i].borrow().unready {
                self.make_ready(i, &before, &before)
                    .await
                    .map_err(at(Stage::Readiness))?;
            }
            // Otherwise the read under way says whether it is.
            if !self.behind(group) {
                self.completed(i, &before);
            }
            return Ok(Ended::Quiet);
        }
        // Another worker passes it: calling the runner would only open sessions to be refused.
        if self.lease_held(group).await.map_err(at(Stage::Lease))? {
            self.tell(i, &mut self.tracks[i].borrow_mut(), &before);
            return Ok(Ended::Contended { recovering: false });
        }
        let ran = match self.host.run(i).await {
            RunReply::Ran(ran) => ran,
            RunReply::Contended => {
                self.tell(i, &mut self.tracks[i].borrow_mut(), &before);
                return Ok(Ended::Contended { recovering: false });
            }
            RunReply::Failed(cause) => return Err((Stage::Run, cause.into())),
        };
        let after = self.store.stored(group).await.map_err(at(Stage::After))?;
        self.keep(i, &after);
        self.fresh_heads(group).await.map_err(at(Stage::After))?;
        let confirmed = {
            let mut track = self.tracks[i].borrow_mut();
            track.seen.confirm(group, &before, &ran, &after)
        };
        let processed = match confirmed {
            Confirmed::Refused => return Err((Stage::Confirm, Cause::Refused.into())),
            // The other worker published what it left, which is newer.
            Confirmed::Overtaken => 0,
            Confirmed::Applied { processed } => {
                let status = self.status(i, &after);
                let published = self
                    .store
                    .publish(&Receipt {
                        group,
                        owner: &ran.owner,
                        token: ran.token,
                        processed,
                        stored: &after,
                        status: &status,
                    })
                    .await;
                // The rows have moved all the same.
                self.tracks[i].borrow_mut().unready |= !matches!(published, Ok(true));
                // A receipt of a later lease is there already, or none was written.
                if !published.map_err(at(Stage::Confirm))? {
                    return Err((Stage::Confirm, Cause::Refused.into()));
                }
                processed
            }
        };
        // While an event waits, the group's other sources go on as in any pass. Only once
        // they have nothing left does the group back off.
        if ran.waits && processed == 0 {
            self.make_ready(i, &after, &before)
                .await
                .map_err(at(Stage::Readiness))?;
            return Err((Stage::Run, Cause::Waiting.into()));
        }
        {
            let mut track = self.tracks[i].borrow_mut();
            let first = track.rests_until.is_none();
            let rest = rest_ms(&group.runner_name(), ms_since(self.began), first);
            track.rests_until = Some(Instant::now() + Duration::from_millis(rest));
        }
        self.completed(i, &after);
        self.make_ready(i, &after, &before)
            .await
            .map_err(at(Stage::Readiness))?;
        Ok(if processed > 0 {
            Ended::Moved
        } else {
            Ended::Quiet
        })
    }

    fn completed(&self, i: usize, stored: &Stored) {
        let mut track = self.tracks[i].borrow_mut();
        self.tell(i, &mut track, stored);
        track.failing = false;
        self.host.report(Event::Completed { group: i });
        // The rebuild completed on another worker, so no recovery here reported it.
        if track.held_open.take().is_some() {
            self.host.report(Event::Recovery {
                group: i,
                outcome: Recovery::Recovered,
            });
        }
    }

    /// Records every member that is past where `before` had it, or all of them if that has
    /// failed since it was last done.
    async fn make_ready(&self, i: usize, now: &Stored, before: &Stored) -> Result<(), Failure> {
        let unready = std::mem::replace(&mut self.tracks[i].borrow_mut().unready, true);
        let previous = (!unready).then_some(before);
        self.record_ready(&self.groups[i].group, now, previous)
            .await?;
        self.tracks[i].borrow_mut().unready = false;
        Ok(())
    }

    /// Records every member that is past where `previous` had it.
    async fn record_ready(
        &self,
        group: &Group,
        stored: &Stored,
        previous: Option<&Stored>,
    ) -> Result<(), Failure> {
        for (member, now) in stored.members.iter().enumerate() {
            let at = now.position.unwrap_or(0);
            let was = previous.map(|stored| stored.members[member].position.unwrap_or(0));
            if was.is_none_or(|was| at > was) {
                self.store.record_ready(group, member, at).await?;
            }
        }
        Ok(())
    }

    /// One step of a recovery. Between two steps the other groups have their turns.
    async fn recover(&self, i: usize) -> Ended {
        let group = &self.groups[i].group;
        let mut why = STEP_FAILED;
        let (step, token) = match self.host.recover(i).await {
            StepReply::Stepped { token, step } => {
                self.controlled(true);
                (step, Some(token))
            }
            StepReply::Contended => (Step::Contended, None),
            StepReply::Failed(cause) => {
                if cause == Cause::Overrun {
                    why = STEP_OVERRAN;
                } else if cause == Cause::Waiting {
                    why = STEP_WAITS;
                } else {
                    // A step says only that it failed, not whether the control plane did.
                    let _ = self.lease_held(group).await;
                }
                (Step::Failed, None)
            }
        };
        let then = {
            let mut track = self.tracks[i].borrow_mut();
            let track = &mut *track;
            let outranked = token.is_none_or(|token| track.seen.outranks(token));
            match &mut track.recovering {
                Some(recovering) if outranked => recovering.steps.then(step),
                _ => Then::Failed,
            }
        };
        if let Then::Again { clear: true } | Then::Settle { clear: true } = then {
            // Best effort, as for the TypeScript runner: what is recorded expires.
            let _ = self.store.clear_ready(group).await;
        }
        let outcome = match then {
            Then::Again { .. } => {
                let mut track = self.tracks[i].borrow_mut();
                let told = track.recovering.as_mut().map(|r| &mut r.told);
                if told.is_some_and(|told| !std::mem::replace(told, true)) {
                    self.host.report(Event::Recovering { group: i });
                }
                return Ended::Continues;
            }
            Then::Contended => Recovery::Contended,
            Then::Failed => Recovery::Failed(match step {
                Step::Reset => RESET_TWICE,
                _ => STEP_FAILED,
            }),
            Then::Explain => match self.explained(i).await {
                Some(held) => return self.held_open(i, held).await,
                None => Recovery::Failed(why),
            },
            Then::Settle { .. } => match self.store.stored(group).await {
                Ok(stored) if stored.settled(group) => {
                    let _ = self.record_ready(group, &stored, None).await;
                    self.tell(i, &mut self.tracks[i].borrow_mut(), &stored);
                    Recovery::Recovered
                }
                Ok(_) => Recovery::Failed(UNSETTLED),
                Err(_) => Recovery::Failed(UNREAD),
            },
        };
        self.recovery_ended(i, outcome)
    }

    /// Why the host refused a step: a finished replay that a blocked stream holds open, or
    /// None, and then it failed.
    async fn explained(&self, i: usize) -> Option<HeldOpen> {
        let group = &self.groups[i].group;
        let stored = self.store.stored(group).await.ok()?;
        let track = self.tracks[i].borrow();
        let heads = &track.recovering.as_ref()?.heads;
        let rebuild = stored.held_open(group, heads)?;
        Some(HeldOpen {
            rebuild,
            stored,
            at: Instant::now(),
        })
    }

    async fn held_open(&self, i: usize, held: HeldOpen) -> Ended {
        let group = &self.groups[i].group;
        let (cleared, previous) = {
            let mut track = self.tracks[i].borrow_mut();
            let cleared = track.recovering.as_ref().is_some_and(|r| r.steps.cleared());
            // A reset starts another rebuild, so an unchanged one has only moved forward.
            let previous = track.held_open.take();
            (cleared, previous)
        };
        let known = previous.is_some();
        let previous = previous.filter(|was| !cleared && was.rebuild == held.rebuild);
        if !cleared && previous.is_none() {
            let _ = self.store.clear_ready(group).await;
        }
        let was = previous.as_ref().map(|was| &was.stored);
        let _ = self.record_ready(group, &held.stored, was).await;
        let status = self.tell(i, &mut self.tracks[i].borrow_mut(), &held.stored);
        let _ = self
            .store
            .publish_held_open(group, &held.stored, &status)
            .await;
        self.tracks[i].borrow_mut().held_open = Some(held);
        if known {
            self.end_recovery(i);
            return Ended::Quiet;
        }
        self.recovery_ended(i, Recovery::Blocked)
    }

    fn end_recovery(&self, i: usize) {
        self.tracks[i].borrow_mut().recovering = None;
        self.gates[i].recovering.set(false);
    }

    fn recovery_ended(&self, i: usize, outcome: Recovery) -> Ended {
        self.end_recovery(i);
        if matches!(outcome, Recovery::Failed(_)) {
            self.tell_positions(i);
        }
        let mut track = self.tracks[i].borrow_mut();
        // Another worker applying the other streams leaves the rebuild as blocked as it was.
        if outcome == Recovery::Contended && track.held_open.is_some() {
            return Ended::Quiet;
        }
        let ended = match outcome {
            Recovery::Recovered => {
                track.failing = false;
                self.host.report(Event::Completed { group: i });
                Ended::Moved
            }
            Recovery::Blocked => Ended::Quiet,
            Recovery::Contended => Ended::Contended { recovering: true },
            Recovery::Failed(why) => {
                track.failing = true;
                match why {
                    STEP_WAITS => Ended::Waits,
                    _ => Ended::Failed,
                }
            }
        };
        if outcome != Recovery::Blocked {
            track.held_open = None;
        }
        self.host.report(Event::Recovery { group: i, outcome });
        ended
    }
}

pub const STEP_FAILED: &str = "Native projection group recovery step failed; handback required.";
pub const STEP_OVERRAN: &str =
    "Native projection group recovery step ran out of time on its host; a later one goes on.";
const RESET_TWICE: &str = "Native projection group recovery reset twice; handback required.";
pub const STEP_WAITS: &str =
    "Native projection group recovery waits for another projection; a later step goes on.";
pub const UNSETTLED: &str =
    "Native projection group recovery left the group unrecovered; handback required.";
pub const UNREAD: &str =
    "Native projection group recovery could not read the group's status in time.";

/// From 0 to 1, so that the workers' groups do not all come back at once.
fn random() -> f64 {
    RandomState::new().hash_one(()) as f64 / u64::MAX as f64
}

fn pass_due(rests_until: Option<Instant>) -> bool {
    rests_until.is_none_or(|until| Instant::now() >= until)
}

fn ms_since(at: Instant) -> u64 {
    u64::try_from(at.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Polls every future to completion together, in place, and keeps their order.
async fn join_all<F: Future>(futures: impl Iterator<Item = F>) -> Vec<F::Output> {
    let mut waiting: Vec<Pin<Box<F>>> = futures.map(Box::pin).collect();
    let mut outputs: Vec<Option<F::Output>> = waiting.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        for (future, output) in waiting.iter_mut().zip(&mut outputs) {
            if output.is_none()
                && let Poll::Ready(value) = future.as_mut().poll(cx)
            {
                *output = Some(value);
            }
        }
        if outputs.iter().all(Option::is_some) {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    outputs.into_iter().flatten().collect()
}

#[cfg(test)]
#[path = "crowd_tests.rs"]
mod crowd_tests;
#[cfg(test)]
#[path = "failover_tests.rs"]
mod failover_tests;
#[cfg(test)]
#[path = "schedule_tests.rs"]
mod tests;
