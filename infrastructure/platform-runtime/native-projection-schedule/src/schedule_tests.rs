use super::*;
use crate::decide::{Member, RanMember, Reset, StoredMember};
use crate::places::Places;
use serde_json::json;
use tokio::time::sleep;

#[path = "early_turn_tests.rs"]
mod early_turns;
#[path = "second_turn_tests.rs"]
mod second_turns;

const KEYS: [&str; 3] = ["a:v1", "b:v1", "c:v1"];
const NAMES: [&str; 3] = ["a", "b", "c"];
/// Group a reads `one`, the others read `two`. Each has a context of its own.
const CONTEXTS: [&str; 3] = ["x", "y", "z"];
/// Every group handles an item, and each something of its own.
const TYPES: [&[&str]; 3] = [&["item", "a"], &["item", "b"], &["item", "c"]];

fn group(i: usize) -> Group {
    Group {
        context: CONTEXTS[i],
        projection: NAMES[i],
        revision: 2,
        reset: Reset::Truncate,
        members: vec![Member {
            checkpoint: KEYS[i],
            source: if i == 0 { "one" } else { "two" },
            event_types: TYPES[i],
            cascade_budget: 0,
        }],
        awaits: &[],
    }
}

fn scheduled(i: usize) -> Scheduled {
    let group = group(i);
    let status = json!({
        "projectionName": group.projection, "targetContextName": group.context,
        "projectionRevision": 2,
        "subscriptions": [{
            "checkpointKey": KEYS[i], "sourceContextName": group.members[0].source,
            "targetContextName": group.context, "projectionName": group.projection,
        }],
    });
    let template = Template::new(&group, status).unwrap();
    Scheduled {
        group,
        template,
        share: None,
    }
}

pub(super) fn active(position: i64) -> Stored {
    Stored {
        revision: Some(2),
        state: Some("active".into()),
        active: Some(1),
        members: vec![StoredMember {
            position: Some(position),
            marker: Some(position),
            owner: Some("native-1".into()),
            token: Some(1),
            ..StoredMember::default()
        }],
        ..Stored::default()
    }
}

/// The rows of three groups, and what is done with them.
struct World {
    stored: RefCell<Vec<Stored>>,
    /// The rows of the first as a look that began earlier brings them.
    earlier: RefCell<Option<Stored>>,
    heads: RefCell<BTreeMap<&'static str, i64>>,
    token: Cell<i64>,
    /// Contexts that refuse to be read.
    down: RefCell<Vec<&'static str>>,
    /// Contexts that do not answer.
    hanging: RefCell<Vec<&'static str>>,
    /// Groups whose passes open a database that refuses.
    refusing: RefCell<Vec<usize>>,
    /// Sources whose events are being appended all the time, and how long each append takes.
    fenced: RefCell<Vec<(&'static str, Duration)>>,
    held: Cell<bool>,
    /// The control plane does not answer.
    uncontrolled: Cell<bool>,
    /// A later lease's receipt is there already.
    superseded: Cell<bool>,
    /// The events that are no items, by source and position.
    kinds: RefCell<Vec<(&'static str, i64, &'static str)>>,
    /// The reads of a source's latest events fail.
    unscanned: Cell<bool>,
    /// How long such a read takes.
    scanning: Cell<Duration>,
    /// The next moves of checkpoints find other rows than were last read.
    changed: Cell<bool>,
    /// The next move of checkpoints does so, but its answer is lost.
    unanswered: Cell<bool>,
    /// The next record of readiness is lost.
    unrecorded: Cell<bool>,
    /// A group whose passes apply one event each.
    pages: Cell<Option<usize>>,
    /// A group whose latest event waits for another projection.
    waiting: Cell<Option<usize>>,
    /// How long a move of checkpoints takes.
    moving: Cell<Duration>,
    /// Group b waits for the checkpoint of c.
    awaiting: Cell<bool>,
    /// Where that has to be for b to apply anything.
    until: Cell<Option<i64>>,
    /// b's pass fails as `waiting`, after it applied the events before that one.
    refused: Cell<bool>,
    /// What the next runs of a group answer instead of applying everything.
    runs: RefCell<Vec<(usize, RunReply)>>,
    steps: RefCell<Vec<(usize, Step)>>,
    took: Cell<Duration>,
    /// A group whose passes take longer than that.
    slow: Cell<Option<(usize, Duration)>>,
    /// What each group needs beside another. Without, one at a time has its turn.
    shares: RefCell<[Option<Share>; 3]>,
    /// Which of them may have a turn beside another.
    may: Cell<Beside>,
    running: RefCell<Vec<usize>>,
    log: RefCell<Vec<String>>,
    events: RefCell<Vec<Event>>,
    looks: Looks,
    places: Places,
}

/// A pass or step of a group, until it is dropped.
struct Works<'a>(&'a World, usize);

impl Drop for Works<'_> {
    fn drop(&mut self) {
        self.0.running.borrow_mut().retain(|i| *i != self.1);
    }
}

impl World {
    fn new() -> Self {
        Self {
            stored: RefCell::new((0..3).map(|_| active(5)).collect()),
            heads: RefCell::new(BTreeMap::from([("one", 5), ("two", 5)])),
            token: Cell::new(1),
            down: RefCell::default(),
            hanging: RefCell::default(),
            refusing: RefCell::default(),
            fenced: RefCell::default(),
            held: Cell::new(false),
            uncontrolled: Cell::new(false),
            superseded: Cell::new(false),
            kinds: RefCell::default(),
            unscanned: Cell::new(false),
            scanning: Cell::new(Duration::ZERO),
            changed: Cell::new(false),
            unanswered: Cell::new(false),
            unrecorded: Cell::new(false),
            pages: Cell::new(None),
            waiting: Cell::new(None),
            moving: Cell::new(Duration::from_millis(5)),
            awaiting: Cell::new(false),
            until: Cell::new(None),
            refused: Cell::new(false),
            runs: RefCell::default(),
            steps: RefCell::default(),
            took: Cell::new(Duration::from_millis(10)),
            slow: Cell::new(None),
            shares: RefCell::default(),
            may: Cell::new(Beside::Small),
            running: RefCell::default(),
            earlier: RefCell::default(),
            log: RefCell::default(),
            events: RefCell::default(),
            looks: Looks::default(),
            places: Places::default(),
        }
    }

    fn note(&self, line: String) {
        self.log.borrow_mut().push(line);
    }

    fn noted(&self) -> Vec<String> {
        self.log.take()
    }

    fn fits(&self, i: usize) -> bool {
        let shares = self.shares.borrow();
        let running = self.running.borrow();
        let mut others = running.iter().map(|other| (&shares[i], &shares[*other]));
        others.all(|pair| !matches!(pair, (Some(ours), Some(theirs)) if !ours.beside(theirs)))
    }

    fn begins(&self, i: usize, what: &str) -> Works<'_> {
        let shares = self.shares.borrow();
        let mut running = self.running.borrow_mut();
        match running.as_slice() {
            [] => self.note(format!("{what} {}", NAMES[i])),
            [other] => {
                let pair = [&shares[i], &shares[*other]];
                let [Some(ours), Some(theirs)] = pair else {
                    panic!("two passes at once");
                };
                assert!(ours.beside(theirs), "{ours:?} beside {theirs:?}");
                // A step may begin in the first turn while the second one's pass goes on.
                self.note(format!("{what} {} beside {}", NAMES[i], NAMES[*other]));
            }
            others => panic!("{} beside {others:?}", NAMES[i]),
        }
        running.push(i);
        Works(self, i)
    }

    fn count(&self, line: &str) -> usize {
        self.log.borrow().iter().filter(|l| *l == line).count()
    }

    async fn reach(&self, context: &str, limit: u64) -> Result<(), Failure> {
        if self.hanging.borrow().contains(&context) {
            seconds(limit).await;
            return Err(Cause::Deadline.into());
        }
        if self.down.borrow().contains(&context) {
            return Err(Cause::Connect.into());
        }
        Ok(())
    }

    fn append(&self, source: &'static str) {
        *self.heads.borrow_mut().get_mut(source).unwrap() += 1;
    }

    fn append_a(&self, kind: &'static str, source: &'static str) {
        self.append(source);
        let at = self.heads.borrow()[source];
        self.kinds.borrow_mut().push((source, at, kind));
    }

    fn next_token(&self) -> i64 {
        self.token.set(self.token.get() + 1);
        self.token.get()
    }

    /// Applies everything, as a pass of this owner does.
    fn apply(&self, i: usize, owner: &str) -> Ran {
        let mut head = self.heads.borrow()[group(i).members[0].source];
        let token = self.next_token();
        let mut stored = self.stored.borrow_mut();
        let awaited = stored[2].members[0].position;
        let held = self
            .until
            .get()
            .filter(|until| i == 1 && awaited < Some(*until));
        let member = &mut stored[i].members[0];
        if self.pages.get() == Some(i) {
            head = head.min(member.position.unwrap_or(0) + 1);
        }
        let waits = self.waiting.get() == Some(i);
        if waits {
            head = (head - 1).max(member.position.unwrap_or(0));
        }
        if let Some(until) = held {
            let own = member.position.unwrap_or(0);
            head = if self.refused.get() {
                head.min(until - 1).max(own)
            } else {
                own
            };
        }
        let processed = head - member.position.unwrap_or(0);
        if processed > 0 {
            member.position = Some(head);
            member.marker = Some(head);
            member.owner = Some(owner.into());
            member.token = Some(token);
        }
        Ran {
            owner: owner.into(),
            token,
            members: vec![Some(RanMember {
                checkpoint: head,
                processed: processed.unsigned_abs(),
            })],
            waits: waits || held.is_some(),
        }
    }

    fn recoveries(&self) -> Vec<Recovery> {
        let events = self.events.borrow();
        let outcomes = events.iter().filter_map(|event| match event {
            Event::Recovery { outcome, .. } => Some(*outcome),
            _ => None,
        });
        outcomes.collect()
    }
}

impl Store for World {
    async fn tick(&self, context: &str, groups: &[&Group]) -> Result<ContextRows, Failure> {
        self.reach(context, 5).await?;
        let mut rows = Vec::new();
        for group in groups {
            let i = NAMES.iter().position(|n| *n == group.projection).unwrap();
            let earlier = self.earlier.borrow().clone().filter(|_| i == 0);
            rows.push(earlier.unwrap_or_else(|| self.stored.borrow()[i].clone()));
        }
        Ok(ContextRows {
            taken: self.heads.borrow().get(context).copied().unwrap_or(0),
            groups: rows,
        })
    }

    async fn stored(&self, group: &Group) -> Result<Stored, Failure> {
        self.reach(group.context, 10).await?;
        let i = NAMES.iter().position(|n| *n == group.projection).unwrap();
        Ok(self.stored.borrow()[i].clone())
    }

    async fn head(&self, source: &str, patience: Duration) -> Result<Option<i64>, Failure> {
        self.reach(source, 5).await?;
        let fenced = self.fenced.borrow().clone();
        if let Some((_, takes)) = fenced.iter().find(|(name, _)| *name == source) {
            sleep(patience.min(*takes)).await;
            if *takes > patience {
                return Ok(None);
            }
        }
        self.note(format!("head {source}"));
        Ok(Some(self.heads.borrow()[source]))
    }

    async fn restore_zero_marker(&self, group: &Group, member: usize) -> Result<(), Failure> {
        let i = NAMES.iter().position(|n| *n == group.projection).unwrap();
        self.stored.borrow_mut()[i].members[member].marker = Some(0);
        self.note(format!("restore {}", group.projection));
        Ok(())
    }

    async fn lease_held(&self, _: &Group) -> Result<bool, Failure> {
        if self.uncontrolled.get() {
            return Err(Cause::Connect.into());
        }
        Ok(self.held.get())
    }

    async fn publish(&self, receipt: &Receipt<'_>) -> Result<bool, Failure> {
        if self.superseded.get() {
            return Ok(false);
        }
        self.note(format!(
            "publish {} {} {}",
            receipt.group.projection, receipt.processed, receipt.status["state"]
        ));
        Ok(true)
    }

    async fn publish_held_open(&self, group: &Group, _: &Stored, _: &Value) -> Result<(), Failure> {
        self.note(format!("publish-held-open {}", group.projection));
        Ok(())
    }

    async fn record_ready(&self, group: &Group, _: usize, position: i64) -> Result<(), Failure> {
        if self.unrecorded.take() {
            return Err(Cause::Connect.into());
        }
        self.note(format!("ready {} {position}", group.projection));
        Ok(())
    }

    async fn clear_ready(&self, group: &Group) -> Result<(), Failure> {
        self.note(format!("clear {}", group.projection));
        Ok(())
    }

    async fn recent(&self, source: &str, after: i64, through: i64) -> Result<Recent, Failure> {
        self.reach(source, 5).await?;
        if self.unscanned.get() {
            return Err(Cause::Database.into());
        }
        if !self.scanning.get().is_zero() {
            sleep(self.scanning.get()).await;
        }
        self.note(format!("recent {source} {after} {through}"));
        let kinds = self.kinds.borrow();
        let kind = |at: i64| {
            let known = kinds.iter().find(|(s, p, _)| *s == source && *p == at);
            known.map_or("item", |(.., kind)| kind).to_owned()
        };
        let mut last = BTreeMap::new();
        for at in after + 1..=through {
            last.insert(kind(at), at);
        }
        Ok(Recent::new(after, through, last))
    }

    async fn advance(
        &self,
        group: &Group,
        before: &Stored,
        after: &Stored,
        status: &Value,
    ) -> Result<Advance, Failure> {
        sleep(self.moving.get()).await;
        if self.uncontrolled.get() {
            return Err(Cause::Connect.into());
        }
        if self.held.get() {
            return Ok(Advance::Contended);
        }
        let i = NAMES.iter().position(|n| *n == group.projection).unwrap();
        let mut stored = self.stored.borrow_mut();
        // As in the statement, only a later lease number would matter, and there is none.
        let unleased = |stored: &Stored| {
            let mut stored = stored.clone();
            for member in &mut stored.members {
                member.owner = None;
                member.token = None;
            }
            stored
        };
        if self.changed.get() || unleased(&stored[i]) != unleased(before) {
            return Ok(Advance::Refused);
        }
        let token = self.next_token();
        stored[i] = after.clone();
        stored[i].members[0].token = Some(token);
        if self.unanswered.take() {
            return Err(Cause::Connect.into());
        }
        let to = after.members[0].position.unwrap();
        self.note(format!(
            "move {} {to} {}",
            group.projection, status["state"]
        ));
        Ok(Advance::Moved { token })
    }
}

impl Host for World {
    async fn run(&self, i: usize) -> RunReply {
        // As the admission has it: one that needs what the other has waits until that ends.
        while !self.fits(i) {
            sleep(Duration::from_millis(10)).await;
        }
        let works = self.begins(i, "run");
        let slow = self.slow.get().filter(|(group, _)| *group == i);
        sleep(slow.map_or(self.took.get(), |(_, takes)| takes)).await;
        drop(works);
        let mut runs = self.runs.borrow_mut();
        match runs.iter().position(|(group, _)| *group == i) {
            Some(at) => runs.remove(at).1,
            None => {
                drop(runs);
                let ran = self.apply(i, "native-1");
                if ran.waits && self.refused.get() {
                    return RunReply::Failed(Cause::Waiting);
                }
                RunReply::Ran(ran)
            }
        }
    }

    async fn recover(&self, i: usize) -> StepReply {
        let works = self.begins(i, "step");
        sleep(self.took.get()).await;
        drop(works);
        let mut steps = self.steps.borrow_mut();
        let at = steps.iter().position(|(group, _)| *group == i);
        match at.map(|at| steps.remove(at).1).unwrap_or(Step::Failed) {
            Step::Failed if self.waiting.get() == Some(i) => StepReply::Failed(Cause::Waiting),
            Step::Failed => StepReply::Failed(Cause::Refused),
            Step::Contended => StepReply::Contended,
            step => {
                if step == Step::Completed {
                    let mut stored = active(5);
                    stored.active = Some(2);
                    self.stored.borrow_mut()[i] = stored;
                }
                StepReply::Stepped {
                    token: self.next_token(),
                    step,
                }
            }
        }
    }

    fn refuses(&self, i: usize) -> Option<Cause> {
        self.refusing
            .borrow()
            .contains(&i)
            .then_some(Cause::Refused)
    }

    fn due(&self, i: usize) -> u64 {
        self.places.due(NAMES[i])
    }

    fn over(&self, i: usize, waits: bool) {
        self.places.over(NAMES[i], waits);
    }

    fn report(&self, event: Event) {
        self.events.borrow_mut().push(event);
    }
}

/// Runs the schedule beside `script`, then stops it.
async fn during(world: &World, script: impl AsyncFnOnce(&[Gate])) {
    let mut groups: Vec<Scheduled> = (0..3).map(scheduled).collect();
    if world.awaiting.get() {
        groups[1].group.awaits = &[KEYS[2]];
    }
    for (group, share) in groups.iter_mut().zip(world.shares.borrow().iter()) {
        group.share.clone_from(share);
    }
    let gates: Vec<Gate> = (0..3).map(|_| Gate::default()).collect();
    let stop = Notify::new();
    let refs: Vec<&Gate> = gates.iter().collect();
    let (poll, may) = (Duration::from_secs(1), world.may.get());
    let schedule = Schedule::new(&groups, &refs, world, world, poll, may);
    let running = async {
        tokio::select! {
            biased;
            () = schedule.run(stop.notified()) => {}
            () = schedule.told(&world.looks) => {}
        }
    };
    tokio::join!(running, async {
        script(&gates).await;
        stop.notify_one();
    });
}

async fn seconds(n: u64) {
    sleep(Duration::from_secs(n)).await;
}

#[tokio::test(start_paused = true)]
async fn a_quiet_group_passes_once_then_at_its_own_moment_and_every_five_minutes_after() {
    let world = World::new();
    during(&world, async |_| {
        // Group a's moment is 57 s after the start, b's 287 s and c's 85 s.
        seconds(50).await;
        assert_eq!(world.count("run a"), 1);
        assert_eq!(world.count("publish a 0 \"caught-up\""), 1);
        // One read of each source found nothing new after the first pass of its groups.
        assert!(world.count("head one") <= 2, "{}", world.count("head one"));
        let runs = || ["run a", "run b", "run c"].map(|run| world.count(run));
        for (wait, passes) in [
            (15, [2, 1, 1]),
            (30, [2, 1, 2]),
            (250, [2, 2, 2]),
            (15, [3, 2, 2]),
            (30, [3, 2, 3]),
            (200, [3, 3, 3]),
        ] {
            seconds(wait).await;
            assert_eq!(runs(), passes);
        }
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_new_event_passes_every_group_that_reads_its_source() {
    let world = World::new();
    during(&world, async |_| {
        seconds(5).await;
        world.noted();
        world.append("two");
        seconds(5).await;
        let log = world.noted();
        for line in [
            "run b",
            "publish b 1 \"caught-up\"",
            "ready b 6",
            "ready c 6",
        ] {
            assert_eq!(log.iter().filter(|l| *l == line).count(), 1, "{log:?}");
        }
        assert!(!log.contains(&"run a".to_owned()), "{log:?}");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_group_that_handles_none_of_the_new_events_has_no_turn() {
    let world = World::new();
    during(&world, async |_| {
        seconds(5).await;
        world.noted();
        world.events.take();
        world.append_a("c", "two");
        seconds(5).await;
        let log = world.noted();
        for line in [
            "recent two 5 6",
            "move b 6 \"caught-up\"",
            "ready b 6",
            "run c",
            "ready c 6",
        ] {
            assert_eq!(log.iter().filter(|l| *l == line).count(), 1, "{log:?}");
        }
        assert!(!log.contains(&"run b".to_owned()), "{log:?}");
        assert!(
            world
                .events
                .borrow()
                .contains(&Event::Completed { group: 1 })
        );

        // Its own sessions are tried as often as before all the same.
        for _ in 0..60 {
            world.append_a("other", "two");
            seconds(5).await;
        }
        assert_eq!(world.count("run b"), 1);
        assert_eq!(world.count("run c"), 1);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_group_whose_checkpoint_may_not_be_all_there_is_to_it_has_its_turn() {
    type Change = fn(&World);
    let changes: [(&str, Change); 7] = [
        ("blocked", |w| {
            w.stored.borrow_mut()[1].members[0].blocked = 1
        }),
        ("poison", |w| w.stored.borrow_mut()[1].members[0].poison = 1),
        ("unscanned", |w| w.unscanned.set(true)),
        ("changed", |w| w.changed.set(true)),
        ("far behind", |w| {
            *w.heads.borrow_mut().get_mut("two").unwrap() += 1_000;
        }),
        ("not all handled", |w| {
            w.append_a("b", "two");
        }),
        ("refusing", |w| w.refusing.borrow_mut().push(1)),
    ];
    for (name, change) in changes {
        let world = World::new();
        during(&world, async |_| {
            seconds(5).await;
            change(&world);
            seconds(2).await;
            world.noted();
            world.append_a("other", "two");
            seconds(5).await;
            let moved = world.noted().iter().any(|line| line.starts_with("move b"));
            // Once its turn has handled what there was, the later one is nothing to it.
            assert_eq!(
                moved,
                ["far behind", "not all handled"].contains(&name),
                "{name}"
            );
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_move_waits_for_the_workers_own_pass_and_for_another_workers() {
    let world = World::new();
    during(&world, async |gates| {
        seconds(5).await;
        world.noted();
        let held = gates[1].hold().await;
        world.append_a("other", "two");
        seconds(5).await;
        assert_eq!(world.count("move b 6 \"caught-up\""), 0);
        drop(held);
        seconds(2).await;
        assert_eq!(world.count("move b 6 \"caught-up\""), 1);

        world.held.set(true);
        world.append_a("other", "two");
        seconds(5).await;
        assert_eq!(world.count("move b 7 \"caught-up\""), 0);
        world.held.set(false);
        seconds(2).await;
        assert_eq!(world.count("move b 7 \"caught-up\""), 1);
        assert_eq!(world.count("run b"), 0);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_move_goes_by_the_rows_as_they_are_when_its_time_comes() {
    let world = World::new();
    during(&world, async |_| {
        seconds(5).await;
        world.noted();
        // The move of c waits for that of b.
        world.moving.set(Duration::from_secs(4));
        world.append_a("c", "two");
        world.append_a("other", "two");
        world.stored.borrow_mut()[2] = active(6);
        seconds(2).await;
        // A rebuild has completed since, which has not applied the event before it yet.
        let mut rebuilt = active(5);
        rebuilt.active = Some(2);
        world.stored.borrow_mut()[2] = rebuilt;
        seconds(20).await;
        let log = world.noted();
        let of_c = log
            .iter()
            .filter(|l| l.starts_with("run c") || l.starts_with("move c"));
        assert_eq!(of_c.collect::<Vec<_>>(), ["run c"], "{log:?}");
        assert_eq!(world.stored.borrow()[2].members[0].position, Some(7));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_source_that_goes_on_all_the_time_has_every_group_moved_in_turn() {
    // With the longer read, moves end while it is under way.
    for (scanning, moving) in [
        (0, 1_500),
        (300, 1_100),
        (700, 1_300),
        (700, 1_700),
        (900, 1_400),
    ] {
        let world = World::new();
        during(&world, async |_| {
            seconds(5).await;
            world.noted();
            world.scanning.set(Duration::from_millis(scanning));
            world.moving.set(Duration::from_millis(moving));
            for _ in 0..40 {
                world.append_a("other", "two");
                seconds(1).await;
            }
            let log = world.noted();
            let moves = log.iter().filter_map(|line| line.strip_prefix("move "));
            let moves: Vec<&str> = moves.map(|line| &line[..1]).collect();
            assert!(moves.len() >= 10, "{scanning}: {log:?}");
            let again = moves.windows(2).any(|two| two[0] == two[1]);
            assert!(!again, "{scanning} {moving}: {moves:?}");
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn an_event_to_handle_that_comes_before_a_move_has_its_turn_without_it() {
    let world = World::new();
    during(&world, async |_| {
        seconds(5).await;
        world.noted();
        // The move of c waits for that of b.
        world.moving.set(Duration::from_secs(5));
        world.append_a("other", "two");
        seconds(2).await;
        world.append_a("c", "two");
        seconds(2).await;
        assert_eq!(world.count("run c"), 1);
        assert_eq!(world.count("move b 6 \"caught-up\""), 0);
        seconds(10).await;
        assert_eq!(world.count("run c"), 1);
        assert!(!world.noted().iter().any(|l| l.starts_with("move c")));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn an_event_to_handle_that_comes_during_a_move_has_its_turn_right_after() {
    let world = World::new();
    during(&world, async |_| {
        // The looks are at whole seconds.
        sleep(Duration::from_millis(5_500)).await;
        world.noted();
        world.moving.set(Duration::from_millis(1_400));
        world.append_a("other", "two");
        seconds(1).await;
        world.append_a("b", "two");
        while world.count("move b 6 \"caught-up\"") == 0 {
            sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(world.count("run b"), 0);
        sleep(Duration::from_millis(100)).await;
        assert_eq!(world.count("run b"), 1);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn readiness_that_was_not_recorded_with_a_move_is_recorded_after_it() {
    type Loss = fn(&World);
    let losses: [Loss; 2] = [|w| w.unanswered.set(true), |w| w.unrecorded.set(true)];
    for lose in losses {
        let world = World::new();
        during(&world, async |_| {
            seconds(5).await;
            world.noted();
            lose(&world);
            // Only group a reads it.
            world.append_a("other", "one");
            seconds(5).await;
            assert_eq!(world.stored.borrow()[0].members[0].position, Some(6));
            assert_eq!(world.count("ready a 6"), 1);
            assert_eq!(world.count("run a"), 0);
        })
        .await;
    }
}

/// The groups in the order of their passes since they were last noted.
fn order(world: &World) -> Vec<String> {
    let log = world.noted();
    let runs = log.iter().filter_map(|line| line.strip_prefix("run "));
    runs.map(str::to_owned).collect()
}

#[tokio::test(start_paused = true)]
async fn a_group_goes_after_the_one_whose_checkpoint_it_waits_for() {
    for (awaiting, expected) in [(false, ["b", "c"]), (true, ["c", "b"])] {
        let world = World::new();
        world.awaiting.set(awaiting);
        during(&world, async |_| {
            seconds(5).await;
            world.noted();
            world.append("two");
            seconds(5).await;
            assert_eq!(order(&world), expected);
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_group_that_another_waits_for_goes_ahead_once_and_not_until_it_is_done() {
    // Its rebuild, or a backlog of which each pass applies one event.
    for rebuilds in [true, false] {
        let world = World::new();
        world.awaiting.set(true);
        during(&world, async |_| {
            seconds(5).await;
            world.noted();
            world.took.set(Duration::from_secs(1));
            if rebuilds {
                let steps = (0..40).map(|_| (2, Step::Replayed));
                world.steps.borrow_mut().extend(steps);
                world.stored.borrow_mut()[2] = crashed();
            } else {
                *world.heads.borrow_mut().get_mut("two").unwrap() += 40;
                world.pages.set(Some(2));
            }
            world.append("one");
            world.append("two");
            seconds(8).await;
            world.append("one");
            seconds(8).await;
            let log = world.noted();
            let count = |line| log.iter().filter(|l| *l == line).count();
            assert_eq!(count("run a"), 2, "{log:?}");
            assert!(count("run b") >= 1, "{log:?}");
            assert!(count("step c") + count("run c") >= 10, "{log:?}");
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_group_with_nothing_to_handle_lets_the_others_go_first_but_not_for_long() {
    for (busy, expected) in [(1_500, ["a", "c", "b"]), (4_500, ["a", "c", "b"])] {
        let world = World::new();
        during(&world, async |_| {
            seconds(5).await;
            world.noted();
            world.took.set(Duration::from_millis(busy));
            world.append("one");
            seconds(1).await;
            // Group b fell due first, and only its blocked stream asks for a turn.
            world.stored.borrow_mut()[1].members[0].blocked = 1;
            world.append_a("c", "two");
            seconds(20).await;
            assert_eq!(order(&world)[..3], expected, "{busy}");
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_group_with_work_shares_the_time_of_the_round_in_which_all_owe_a_pass() {
    // A few events, or more than are read, of which each pass applies one.
    for (events, takes, expected) in [
        (20, 1, ["a", "a", "b", "a", "c", "a", "a"]),
        (2_000, 1, ["a", "a", "b", "a", "c", "a", "a"]),
        // What its turn out of place took goes to the others first.
        (20, 3, ["a", "a", "b", "c", "a", "a", "a"]),
    ] {
        let world = World::new();
        *world.heads.borrow_mut().get_mut("one").unwrap() += events;
        world.pages.set(Some(0));
        world.took.set(Duration::from_secs(1));
        world.slow.set(Some((0, Duration::from_secs(takes))));
        during(&world, async |_| {
            seconds(30).await;
            assert_eq!(order(&world)[..7], expected, "{events} {takes}");
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_turn_out_of_place_that_somebody_else_had_is_not_paid_back() {
    let world = World::new();
    *world.heads.borrow_mut().get_mut("one").unwrap() += 20;
    world.pages.set(Some(0));
    world.took.set(Duration::from_secs(2));
    world.slow.set(Some((0, Duration::from_secs(3))));
    during(&world, async |_| {
        // Another worker has the group when its second turn comes, out of place.
        sleep(Duration::from_millis(3_500)).await;
        world.runs.borrow_mut().push((0, RunReply::Contended));
        seconds(12).await;
        assert_eq!(order(&world)[..5], ["a", "a", "b", "a", "c"]);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn an_event_that_comes_after_its_groups_first_turn_does_not_wait_for_the_others() {
    let world = World::new();
    world.took.set(Duration::from_millis(2_200));
    during(&world, async |_| {
        sleep(Duration::from_millis(2_300)).await;
        world.append("one");
        seconds(10).await;
        assert_eq!(order(&world)[..4], ["a", "b", "a", "c"]);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_failing_group_backs_off_and_the_others_go_on() {
    let world = World::new();
    let failed = (0..100).map(|_| (0, RunReply::Failed(Cause::Refused)));
    world.runs.borrow_mut().extend(failed);
    during(&world, async |_| {
        seconds(120).await;
        // After 1, 2, 4, 8, 16, 32 and then 60 s.
        assert!((6..=9).contains(&world.count("run a")), "{}", world.count("run a"));
        assert_eq!(world.count("run b"), 1);
        let events = world.events.take();
        let failures = events.iter().filter(|event| {
            matches!(event, Event::Failed { group: 0, stage: Stage::Run, failure } if failure.cause == Cause::Refused)
        });
        assert_eq!(failures.count(), world.count("run a"));

        world.runs.borrow_mut().clear();
        seconds(61).await;
        assert!(world.events.borrow().contains(&Event::Completed { group: 0 }));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_group_with_an_event_that_waits_goes_on_with_the_others_every_few_polls() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        world.events.take();
        world.waiting.set(Some(0));
        world.append("one");
        world.append("one");
        seconds(120).await;
        // At once after the one that moved it, then after 1, 2 and 4 s, then every 5.
        let runs = world.count("run a");
        assert!((23..=28).contains(&runs), "{runs}");
        // What it did apply is told at once, and that it waits each time nothing else is left.
        assert_eq!(world.count("ready a 6"), 1);
        assert_eq!(
            world.count("publish a 1 \"behind\""),
            1,
            "{:?}",
            world.noted()
        );
        let events = world.events.take();
        let waits = Event::Failed {
            group: 0,
            stage: Stage::Run,
            failure: Cause::Waiting.into(),
        };
        let waited = events.iter().filter(|event| **event == waits).count();
        assert_eq!(waited, runs - 1);

        // What another of its sources appended meanwhile is applied with the next pass, and
        // the turns start over from there.
        world.append("one");
        let before = world.count("run a");
        seconds(5).await;
        assert_eq!(world.count("ready a 7"), 1);
        seconds(8).await;
        let runs = world.count("run a") - before;
        assert!((4..=6).contains(&runs), "{runs}");
        world.waiting.set(None);
        seconds(6).await;
        assert_eq!(world.count("ready a 8"), 1);
        assert!(
            world
                .events
                .borrow()
                .contains(&Event::Completed { group: 0 })
        );
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_recovery_with_an_event_that_waits_takes_a_step_every_few_polls() {
    let world = World::new();
    world.stored.borrow_mut()[0] = crashed();
    world.waiting.set(Some(0));
    during(&world, async |_| {
        seconds(60).await;
        let steps = world.count("step a");
        assert!((11..=14).contains(&steps), "{steps}");
        let outcomes = world.recoveries();
        assert!(outcomes.iter().all(|o| *o == Recovery::Failed(STEP_WAITS)));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_held_group_is_asked_again_at_the_same_pace() {
    let world = World::new();
    world.held.set(true);
    during(&world, async |_| {
        seconds(10).await;
        assert_eq!(world.count("run a"), 0);
        let events = world.events.take();
        assert!(!events.iter().any(|e| matches!(e, Event::Failed { .. })));
        world.held.set(false);
        seconds(2).await;
        assert_eq!(world.count("run a"), 1);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn only_the_groups_of_an_unread_context_wait() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        world.events.take();
        // Group b's own rows, and nothing the others need.
        world.down.borrow_mut().push("y");
        world.append("one");
        world.append("two");
        seconds(3).await;
        let log = world.noted();
        assert!(log.contains(&"run a".to_owned()) && log.contains(&"run c".to_owned()));
        assert!(!log.contains(&"run b".to_owned()));
        let events = world.events.take();
        assert!(events.contains(&Event::Unread { contexts: vec!["y"] }));
        let failed = |e: &Event| matches!(e, Event::Failed { group: 1, stage: Stage::Before, failure } if failure.cause == Cause::Connect);
        assert!(events.iter().any(failed));
        assert!(!events.iter().any(|e| matches!(e, Event::Failed { group: 0 | 2, .. })));

        world.down.borrow_mut().clear();
        seconds(10).await;
        assert_eq!(world.count("run b"), 1);
        assert!(world.events.borrow().contains(&Event::Unread { contexts: vec![] }));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_context_that_answers_again_does_not_wait_out_its_groups_back_off() {
    let world = World::new();
    during(&world, async |_| {
        world.down.borrow_mut().push("y");
        // By now group b is asked only once a minute.
        seconds(200).await;
        world.append("two");
        world.down.borrow_mut().clear();
        seconds(7).await;
        assert_eq!(world.count("run b"), 1);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_control_plane_that_answers_again_ends_every_groups_back_off() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.uncontrolled.set(true);
        world.append("one");
        world.append("two");
        // By now each group asks only once a minute, at a time of its own.
        seconds(200).await;
        world.noted();
        world.uncontrolled.set(false);
        let runs = || ["run a", "run b", "run c"].map(|run| world.count(run));
        while runs() == [0; 3] {
            seconds(1).await;
        }
        seconds(2).await;
        assert_eq!(runs(), [1; 3]);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn it_is_told_now_and_then_that_the_looks_go_on() {
    let world = World::new();
    let looked = || {
        let events = world.events.take();
        let looked = |event: &&Event| matches!(event, Event::Looked { .. });
        events.iter().filter(looked).count()
    };
    during(&world, async |_| {
        seconds(2).await;
        assert_eq!(looked(), 1, "each has been looked at once");
        seconds(100).await;
        assert_eq!(looked(), 3);
    })
    .await;
    // Not before a context has been asked for its rows and has had its time to answer.
    let world = World::new();
    world.hanging.borrow_mut().push("y");
    during(&world, async |_| {
        seconds(4).await;
        let events = world.events.take();
        assert!(!events.iter().any(|e| matches!(e, Event::Looked { .. })));
        seconds(3).await;
        let events = world.events.take();
        let at = |is: fn(&Event) -> bool| events.iter().position(is);
        let unread = at(|e| matches!(e, Event::Unread { contexts } if contexts == &["y"]));
        let looked = at(|e| matches!(e, Event::Looked { .. }));
        assert!(unread.is_some() && unread < looked, "{events:?}");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn it_is_told_how_long_a_group_has_waited_for_a_turn() {
    let world = World::new();
    let waited = || {
        let events = world.events.take();
        let waited = events.iter().filter_map(|event| match event {
            Event::Looked { waited } => Some(waited.as_secs()),
            _ => None,
        });
        waited.collect::<Vec<_>>()
    };
    during(&world, async |_| {
        // Nothing is left to do once each has had its first pass.
        seconds(40).await;
        assert_eq!(waited().last(), Some(&0));
        // Each turn ends because somebody else has the group, which is no turn.
        world.held.set(true);
        world.append("one");
        seconds(200).await;
        let told = waited();
        assert!(told.is_sorted() && told.last() > Some(&150), "{told:?}");
        // Whoever has it goes on with it.
        for position in 1..=40 {
            world.stored.borrow_mut()[0] = active(5 + position);
            world.stored.borrow_mut()[1] = active(5 + position);
            world.stored.borrow_mut()[2] = active(5 + position);
            world.heads.borrow_mut().insert("one", 100);
            world.heads.borrow_mut().insert("two", 100);
            seconds(5).await;
        }
        let told = waited();
        assert!(told.last() < Some(&10), "{told:?}");
        seconds(100).await;
        assert!(waited().last() > Some(&60));
        world.held.set(false);
        seconds(70).await;
        assert_eq!(waited().last(), Some(&0));
        // One that fails, or that no session opens for, is told by itself.
        world.refusing.borrow_mut().extend([0, 1, 2]);
        world.append("one");
        seconds(200).await;
        assert!(waited().last() < Some(&5));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_source_it_is_told_of_is_read_at_once_but_not_all_the_time() {
    let world = World::new();
    let ms = |n| sleep(Duration::from_millis(n));
    during(&world, async |_| {
        seconds(5).await;
        ms(100).await;
        world.noted();
        world.append("one");
        world.looks.look_now("one");
        world.looks.look_now("nowhere");
        ms(100).await;
        assert_eq!(world.count("run a"), 1, "{:?}", world.noted());
        assert_eq!(world.count("head two"), 0);
        // Nothing has come since, and each is told of again and again.
        seconds(2).await;
        world.noted();
        for _ in 0..100 {
            world.looks.look_now("one");
            ms(10).await;
        }
        let reads = world.count("head one");
        assert!((8..=11).contains(&reads), "{reads}");
        // Appends wait for a read that takes long, so it has to rest.
        let slow = Duration::from_millis(150);
        world.fenced.borrow_mut().push(("one", slow));
        seconds(2).await;
        world.noted();
        for _ in 0..1_000 {
            world.looks.look_now("one");
            ms(10).await;
        }
        let reads = world.count("head one");
        assert!((8..=12).contains(&reads), "{reads}");
        // The last that it was told of is not lost.
        world.append("one");
        world.looks.look_now("one");
        world.noted();
        ms(1_200).await;
        assert_eq!(world.count("run a"), 1);
    })
    .await;
}

/// A turn that left nothing to do keeps the group waiting for a second, unless it is told.
#[tokio::test(start_paused = true)]
async fn an_event_it_is_told_of_soon_after_a_turn_has_the_next_one_at_once() {
    let world = World::new();
    let ms = |n| sleep(Duration::from_millis(n));
    during(&world, async |_| {
        seconds(5).await;
        for _ in 0..5 {
            world.append("one");
            world.looks.look_now("one");
            ms(250).await;
        }
        assert!(world.stored.borrow()[0].members[0].position == Some(10));
        // While its turn is under way, and in the moment in which that ends.
        world.slow.set(Some((0, Duration::from_millis(300))));
        for wait in [150, 200, 100, 300] {
            world.append("one");
            world.looks.look_now("one");
            ms(wait).await;
        }
        ms(700).await;
        assert_eq!(world.stored.borrow()[0].members[0].position, Some(14));
        // No group here handles these, so nothing is written for them before the next look.
        world.slow.set(None);
        seconds(3).await;
        world.noted();
        for _ in 0..30 {
            world.append_a("other", "one");
            world.looks.look_now("one");
            ms(100).await;
        }
        let noted = world.noted();
        let moves = noted.iter().filter(|line| line.starts_with("move a "));
        // Each look brings one, and another for an event that came while that was written.
        assert!((2..=7).contains(&moves.count()), "{noted:?}");
        // A group that fails is left alone as before, whatever it is told.
        seconds(3).await;
        world.refusing.borrow_mut().push(0);
        world.events.take();
        for _ in 0..100 {
            world.append("one");
            world.looks.look_now("one");
            ms(100).await;
        }
        let events = world.events.take();
        let failed = |e: &&Event| matches!(e, Event::Failed { group: 0, .. });
        let failures = events.iter().filter(failed).count();
        assert!((2..=5).contains(&failures), "{failures}");
    })
    .await;
}

/// Its rows can be read while its passes cannot open their own sessions.
#[tokio::test(start_paused = true)]
async fn a_group_whose_passes_are_refused_backs_off_and_goes_on_once_they_are_not() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.refusing.borrow_mut().push(0);
        world.append("one");
        world.noted();
        world.events.take();
        seconds(200).await;
        assert_eq!(world.count("run a"), 0);
        let events = world.events.take();
        let failed = |e: &&Event| matches!(e, Event::Failed { group: 0, stage: Stage::Before, failure } if failure.cause == Cause::Refused);
        let failures = events.iter().filter(failed).count();
        assert!((6..=10).contains(&failures), "{failures}");
        let told = |e: &&Event| matches!(e, Event::Status { group: 0, .. });
        // Its rows, with each failure and not each second.
        assert_eq!(events.iter().filter(told).count(), failures);
        world.refusing.borrow_mut().clear();
        seconds(3).await;
        assert_eq!(world.count("publish a 1 \"caught-up\""), 1);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_context_that_never_answers_keeps_no_other_group_waiting() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        // Group b's own rows, and nothing the others need.
        world.hanging.borrow_mut().push("y");
        seconds(11).await;
        world.events.take();
        for _ in 0..20 {
            world.noted();
            world.append("one");
            world.append("two");
            seconds(3).await;
            let log = world.noted();
            for line in ["publish a 1 \"caught-up\"", "publish c 1 \"caught-up\""] {
                assert!(log.contains(&line.to_owned()), "{log:?}");
            }
        }
        let events = world.events.take();
        let failed = |e: &&Event| matches!(e, Event::Failed { group: 1, stage: Stage::Before, failure } if failure.cause == Cause::Deadline);
        assert!(events.iter().filter(failed).count() >= 2);
        assert!(!events.iter().any(|e| matches!(e, Event::Failed { group: 0 | 2, .. })));
    })
    .await;
}

/// Neither its remembered end nor the group's own rows say that a group is level with a
/// source nobody can read.
#[tokio::test(start_paused = true)]
async fn a_group_whose_source_goes_unread_fails_with_its_cause() {
    for fenced in [false, true] {
        let world = World::new();
        during(&world, async |_| {
            seconds(3).await;
            world.events.take();
            if fenced {
                let forever = Duration::from_secs(1_000);
                world.fenced.borrow_mut().push(("one", forever));
            } else {
                world.down.borrow_mut().push("one");
            }
            world.append("one");
            if fenced {
                // As long as a pass of the TypeScript dispatcher would have waited.
                seconds(160).await;
                let events = world.events.take();
                assert!(!events.iter().any(|e| matches!(e, Event::Failed { .. } | Event::Unread { .. })), "{events:?}");
            }
            seconds(12).await;
            let cause = if fenced { Cause::Deadline } else { Cause::Connect };
            let events = world.events.take();
            assert!(events.contains(&Event::Unread { contexts: vec!["one"] }));
            assert!(events.iter().any(|e| matches!(e, Event::Failed { group: 0, stage: Stage::Before, failure } if failure.cause == cause)));
            assert!(!events.contains(&Event::Completed { group: 0 }), "{events:?}");
            assert!(!events.iter().any(|e| matches!(e, Event::Failed { group: 1 | 2, .. })));

            world.fenced.borrow_mut().clear();
            world.down.borrow_mut().clear();
            seconds(12).await;
            // Its regular pass may have come before the source could be read again.
            assert_eq!(world.count("publish a 1 \"caught-up\""), 1);
            assert!(world.events.borrow().contains(&Event::Completed { group: 0 }));
        })
        .await;
    }
}

/// An append can take long: until its source's read has failed, nothing is wrong.
#[tokio::test(start_paused = true)]
async fn a_source_read_that_waits_for_an_append_slows_no_other_context() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.events.take();
        world.noted();
        let long = Duration::from_secs(1_000);
        world.fenced.borrow_mut().push(("one", long));
        world.append("one");
        seconds(1).await;
        world.append("two");
        seconds(3).await;
        assert_eq!(world.count("run b"), 1);
        assert_eq!(world.count("run c"), 1);
        assert!(
            !world
                .events
                .borrow()
                .iter()
                .any(|e| matches!(e, Event::Failed { .. }))
        );
    })
    .await;
}

/// An import appends without a gap, each append longer than a first read waits.
#[tokio::test(start_paused = true)]
async fn overlapping_appends_neither_starve_a_group_nor_count_as_an_unread_source() {
    let world = World::new();
    let takes = Duration::from_secs(1);
    world.fenced.borrow_mut().push(("one", takes));
    during(&world, async |_| {
        seconds(5).await;
        assert_eq!(world.count("run a"), 1, "its first head was found");
        for _ in 0..20 {
            world.noted();
            world.append("one");
            world.append("two");
            seconds(6).await;
            let log = world.noted();
            for line in ["publish a 1 \"caught-up\"", "publish b 1 \"caught-up\""] {
                assert!(log.contains(&line.to_owned()), "{log:?}");
            }
        }
        let wrong = |e: &Event| matches!(e, Event::Failed { .. } | Event::Unread { .. });
        assert!(!world.events.borrow().iter().any(wrong));
    })
    .await;
}

/// The worker's alert tells a group that is stuck from one that fails and still moves.
#[tokio::test(start_paused = true)]
async fn each_failure_comes_with_how_far_the_group_got() {
    let world = World::new();
    let failed = (0..100).map(|_| (0, RunReply::Failed(Cause::Deadline)));
    world.runs.borrow_mut().extend(failed);
    during(&world, async |_| {
        seconds(3).await;
        world.append("one");
        world.append("one");
        world.stored.borrow_mut()[0].members[0].position = Some(6);
        world.stored.borrow_mut()[0].members[0].marker = Some(6);
        world.events.take();
        seconds(20).await;
        let events = world.events.take();
        let failures =
            (0..events.len()).filter(|at| matches!(events[*at], Event::Failed { group: 0, .. }));
        let mut count = 0;
        for at in failures {
            count += 1;
            let Some(Event::Status { group: 0, status }) = at.checked_sub(1).map(|at| &events[at])
            else {
                panic!("{events:?}");
            };
            assert_eq!(status["subscriptions"][0]["lastGlobalPosition"], "6");
        }
        assert!(count >= 2, "{events:?}");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_recovery_whose_context_goes_unread_takes_no_further_step() {
    let world = World::new();
    world.stored.borrow_mut()[0] = crashed();
    world.took.set(Duration::from_secs(12));
    *world.steps.borrow_mut() = [Step::Reset, Step::Replayed].map(|step| (0, step)).into();
    during(&world, async |gates| {
        seconds(2).await;
        world.hanging.borrow_mut().push("x");
        seconds(60).await;
        assert_eq!(world.count("step a"), 1);
        assert!(world.recoveries().contains(&Recovery::Failed(UNREAD)));
        assert!(gates[0].hold().await.is_some());
    })
    .await;
}

pub(super) fn crashed() -> Stored {
    let mut stored = active(5);
    stored.members[0].marker = None;
    stored
}

#[tokio::test(start_paused = true)]
async fn a_recovery_takes_its_steps_between_the_others_passes() {
    let world = World::new();
    world.stored.borrow_mut()[0] = crashed();
    world.took.set(Duration::from_secs(4));
    *world.steps.borrow_mut() = [Step::Reset, Step::Replayed, Step::Completed]
        .map(|step| (0, step))
        .into();
    during(&world, async |gates| {
        // While the first step runs.
        seconds(2).await;
        assert!(gates[0].hold().await.is_none(), "held during a recovery");
        seconds(30).await;
        assert!(gates[0].hold().await.is_some());
    })
    .await;
    let log = world.noted();
    let order: Vec<&str> = log
        .iter()
        .filter(|line| line.starts_with("step") || line.starts_with("run"))
        .map(String::as_str)
        .take(5)
        .collect();
    assert_eq!(order, ["step a", "run b", "run c", "step a", "step a"]);
    assert_eq!(log.iter().filter(|l| *l == "clear a").count(), 1);
    assert_eq!(log.iter().filter(|l| *l == "ready a 5").count(), 1);
    assert_eq!(world.recoveries(), [Recovery::Recovered]);
    // The worker is told once that it goes on, before it is told of the end.
    let events = world.events.borrow();
    let all: Vec<usize> = (0..events.len())
        .filter(|at| events[*at] == Event::Recovering { group: 0 })
        .collect();
    let end = events
        .iter()
        .position(|e| matches!(e, Event::Recovery { .. }));
    assert!(all.len() == 1 && Some(all[0]) < end, "{events:?}");
}

#[tokio::test(start_paused = true)]
async fn a_recovery_that_fails_is_tried_again_later_and_later() {
    let world = World::new();
    world.stored.borrow_mut()[0] = crashed();
    during(&world, async |_| {
        seconds(60).await;
        assert!(
            (5..=7).contains(&world.count("step a")),
            "{}",
            world.count("step a")
        );
        assert!(
            world
                .recoveries()
                .iter()
                .all(|o| *o == Recovery::Failed(STEP_FAILED))
        );
        // No step was done here.
        assert!(
            !world
                .events
                .borrow()
                .contains(&Event::Recovering { group: 0 })
        );
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_rebuild_held_open_is_told_once_and_waits_for_a_change() {
    let world = World::new();
    let mut rebuilding = active(5);
    rebuilding.state = Some("rebuilding".into());
    rebuilding.rebuilding = Some(2);
    rebuilding.target_revision = Some(2);
    rebuilding.started_at = Some("then".into());
    rebuilding.members[0].blocked = 1;
    world.stored.borrow_mut()[0] = rebuilding;
    during(&world, async |_| {
        seconds(100).await;
        assert_eq!(world.count("step a"), 1);
        assert_eq!(world.count("publish-held-open a"), 1);
        assert_eq!(world.count("clear a"), 1);
        assert_eq!(world.count("ready a 5"), 1);
        assert_eq!(world.recoveries(), [Recovery::Blocked]);
        world.noted();

        // The other streams' new facts are applied, and only they are recorded.
        world.append("one");
        world.stored.borrow_mut()[0].members[0].position = Some(6);
        world.stored.borrow_mut()[0].members[0].marker = Some(6);
        seconds(5).await;
        assert_eq!(world.count("step a"), 1);
        assert_eq!(world.count("ready a 6"), 1);
        assert_eq!(world.count("clear a"), 0);
        assert_eq!(world.recoveries(), [Recovery::Blocked]);

        // The stream was retried.
        world.stored.borrow_mut()[0].members[0].blocked = 0;
        world.steps.borrow_mut().push((0, Step::Completed));
        seconds(5).await;
        assert_eq!(world.recoveries(), [Recovery::Blocked, Recovery::Recovered]);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_pass_of_the_workers_own_never_overlaps_a_turn() {
    let world = World::new();
    world.took.set(Duration::from_secs(3));
    during(&world, async |gates| {
        seconds(1).await;
        // The first turn, of group a, is under way.
        let began = Instant::now();
        let held = gates[0].hold().await.expect("no recovery");
        assert!(began.elapsed() >= Duration::from_secs(1));
        assert!(!world.log.borrow().is_empty());
        world.append("one");
        seconds(20).await;
        assert_eq!(world.count("run a"), 1, "ran while held");
        drop(held);
        seconds(5).await;
        assert_eq!(world.count("run a"), 2);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn stopping_ends_the_turn_under_way_and_begins_no_other() {
    let world = World::new();
    world.took.set(Duration::from_secs(3));
    during(&world, async |_| seconds(1).await).await;
    let log = world.noted();
    assert_eq!(log.iter().filter(|l| l.starts_with("run")).count(), 1);
    assert_eq!(log.iter().filter(|l| l.starts_with("publish")).count(), 1);
}

#[tokio::test(start_paused = true)]
async fn an_overtaken_pass_publishes_nothing_and_is_no_failure() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        world.events.take();
        world.append("one");
        let ran = world.apply(0, "native-2");
        // Its own reply is older than what the rows show by the time they are read back.
        let older = Ran {
            token: ran.token - 1,
            ..ran
        };
        world.append("one");
        world.runs.borrow_mut().push((0, RunReply::Ran(older)));
        // Long enough for that pass, and not for the next one.
        sleep(Duration::from_millis(1_500)).await;
        let log = world.noted();
        assert!(log.contains(&"run a".to_owned()), "{log:?}");
        let failed = |e: &Event| matches!(e, Event::Failed { .. });
        assert!(!world.events.borrow().iter().any(failed));
        assert!(!log.iter().any(|l| l.starts_with("publish a")), "{log:?}");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_pass_whose_receipt_is_not_taken_fails() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        world.events.take();
        world.superseded.set(true);
        world.append("one");
        sleep(Duration::from_millis(1_500)).await;
        let failed = Event::Failed {
            group: 0,
            stage: Stage::Confirm,
            failure: Cause::Refused.into(),
        };
        let events = world.events.take();
        assert!(events.contains(&failed), "{events:?}");
        assert!(
            !events.contains(&Event::Completed { group: 0 }),
            "{events:?}"
        );
        assert_eq!(world.count("ready a 6"), 0);

        // The rows have moved, so whoever waits for them is told once that can be.
        world.superseded.set(false);
        seconds(10).await;
        assert_eq!(world.count("ready a 6"), 1);
        assert_eq!(world.count("run a"), 1);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_checkpoint_at_zero_gets_its_marker_back() {
    let world = World::new();
    world.heads.borrow_mut().insert("one", 0);
    world.stored.borrow_mut()[0] = active(0);
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        world.stored.borrow_mut()[0].members[0].marker = None;
        seconds(3).await;
        assert_eq!(world.count("restore a"), 1);
        assert_eq!(world.count("run a"), 0);
    })
    .await;
}

/// Its version was raised, so no pass has saved the new checkpoint yet.
#[tokio::test(start_paused = true)]
async fn a_group_without_a_checkpoint_passes_from_the_first_event() {
    let new = || {
        let mut stored = active(5);
        stored.members[0] = StoredMember::default();
        stored
    };
    let world = World::new();
    world.stored.borrow_mut()[1] = new();
    during(&world, async |_| {
        seconds(3).await;
        let log = world.noted();
        for line in [
            "restore b",
            "run b",
            "publish b 5 \"caught-up\"",
            "ready b 5",
        ] {
            assert_eq!(log.iter().filter(|l| *l == line).count(), 1, "{log:?}");
        }
        assert_eq!(world.stored.borrow()[1].members[0].position, Some(5));
    })
    .await;

    // Events it does not handle do not bring its first checkpoint without a pass.
    let world = World::new();
    for at in 1..=5 {
        world.kinds.borrow_mut().push(("two", at, "other"));
    }
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        let mut rebuilt = new();
        rebuilt.active = Some(2);
        world.stored.borrow_mut()[1] = rebuilt;
        seconds(3).await;
        let log = world.noted();
        assert!(log.contains(&"run b".to_owned()), "{log:?}");
        assert!(!log.iter().any(|l| l.starts_with("move b")), "{log:?}");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn rows_a_crash_emptied_before_the_first_checkpoint_are_recovered() {
    let world = World::new();
    world.heads.borrow_mut().insert("one", 0);
    world.stored.borrow_mut()[0] = active(0);
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        {
            let member = &mut world.stored.borrow_mut()[0].members[0];
            member.marker = None;
            member.emptied = true;
        }
        seconds(3).await;
        // A marker written back would hide the loss from the recovery.
        assert_eq!(world.count("restore a"), 0);
        assert!(world.count("step a") > 0);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_change_in_a_groups_health_is_told_without_a_pass() {
    let world = World::new();
    during(&world, async |_| {
        seconds(3).await;
        world.noted();
        world.events.take();
        world.stored.borrow_mut()[0].members[0].blocked = 2;
        seconds(2).await;
        let events = world.events.take();
        let [Event::Status { group: 0, status }] = events.as_slice() else {
            panic!("{events:?}");
        };
        assert_eq!(status["blockedStreamCount"], 2);
        assert_eq!(world.count("run a"), 0);
    })
    .await;
}

#[test]
fn a_group_with_a_checkpoint_behind_what_was_told_has_not_gone_on() {
    let mut stored = active(6);
    let other = stored.members[0].clone();
    stored.members.push(other);
    let went_on = |told: [Option<i64>; 2]| {
        let track = Track {
            told_to: told.to_vec(),
            ..Track::default()
        };
        track.went_on(&stored)
    };
    assert!(went_on([Some(5), Some(6)]));
    assert!(went_on([None, Some(5)]));
    assert!(!went_on([Some(6), Some(6)]));
    assert!(!went_on([Some(5), Some(7)]));
    assert!(!Track::default().went_on(&stored));
}

#[tokio::test(start_paused = true)]
async fn a_checkpoint_that_another_worker_moved_is_told_once() {
    let world = World::new();
    let told = || {
        let events = world.events.take();
        let status = events.iter().filter_map(|event| match event {
            Event::Status { group: 0, status } => {
                let position = status.pointer("/subscriptions/0/lastGlobalPosition");
                position?.as_str().map(str::to_owned)
            }
            _ => None,
        });
        status.collect::<Vec<_>>()
    };
    during(&world, async |_| {
        seconds(5).await;
        world.held.set(true);
        world.append("one");
        // Between two of its own turns, each of which finds that another worker has it.
        sleep(Duration::from_millis(1_500)).await;
        told();
        let moved = active(6).members;
        world.stored.borrow_mut()[0].members = moved;
        seconds(5).await;
        assert_eq!(told(), ["6"]);
        // Rows older than that, as of a look that began before, are not told of.
        world.earlier.replace(Some(active(5)));
        seconds(3).await;
        assert!(!told().contains(&"5".into()));
    })
    .await;
}
