use super::*;
use crate::decide::{Member, RanMember, Reset, StoredMember};
use crate::places::Places;
use serde_json::json;
use tokio::time::sleep;

const KEYS: [&str; 3] = ["a:v1", "b:v1", "c:v1"];
const NAMES: [&str; 3] = ["a", "b", "c"];
/// Group a reads `one`, the others read `two`. Each has a context of its own.
const CONTEXTS: [&str; 3] = ["x", "y", "z"];

fn group(i: usize) -> Group {
    Group {
        context: CONTEXTS[i],
        projection: NAMES[i],
        revision: 2,
        reset: Reset::Truncate,
        members: vec![Member {
            checkpoint: KEYS[i],
            source: if i == 0 { "one" } else { "two" },
            cascade_budget: 0,
        }],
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
    Scheduled { group, template }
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
    /// What the next runs of a group answer instead of applying everything.
    runs: RefCell<Vec<(usize, RunReply)>>,
    steps: RefCell<Vec<(usize, Step)>>,
    took: Cell<Duration>,
    running: Cell<bool>,
    log: RefCell<Vec<String>>,
    events: RefCell<Vec<Event>>,
    places: Places,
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
            runs: RefCell::default(),
            steps: RefCell::default(),
            took: Cell::new(Duration::from_millis(10)),
            running: Cell::new(false),
            log: RefCell::default(),
            events: RefCell::default(),
            places: Places::default(),
        }
    }

    fn note(&self, line: String) {
        self.log.borrow_mut().push(line);
    }

    fn noted(&self) -> Vec<String> {
        self.log.take()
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

    fn next_token(&self) -> i64 {
        self.token.set(self.token.get() + 1);
        self.token.get()
    }

    /// Applies everything, as a pass of this owner does.
    fn apply(&self, i: usize, owner: &str) -> Ran {
        let head = self.heads.borrow()[group(i).members[0].source];
        let token = self.next_token();
        let mut stored = self.stored.borrow_mut();
        let member = &mut stored[i].members[0];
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
            rows.push(self.stored.borrow()[i].clone());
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
        self.note(format!("ready {} {position}", group.projection));
        Ok(())
    }

    async fn clear_ready(&self, group: &Group) -> Result<(), Failure> {
        self.note(format!("clear {}", group.projection));
        Ok(())
    }
}

impl Host for World {
    async fn run(&self, i: usize) -> RunReply {
        assert!(!self.running.replace(true), "two passes at once");
        self.note(format!("run {}", NAMES[i]));
        sleep(self.took.get()).await;
        self.running.set(false);
        let mut runs = self.runs.borrow_mut();
        match runs.iter().position(|(group, _)| *group == i) {
            Some(at) => runs.remove(at).1,
            None => {
                drop(runs);
                RunReply::Ran(self.apply(i, "native-1"))
            }
        }
    }

    async fn recover(&self, i: usize) -> StepReply {
        assert!(!self.running.replace(true), "two passes at once");
        self.note(format!("step {}", NAMES[i]));
        sleep(self.took.get()).await;
        self.running.set(false);
        let mut steps = self.steps.borrow_mut();
        let at = steps.iter().position(|(group, _)| *group == i);
        match at.map(|at| steps.remove(at).1).unwrap_or(Step::Failed) {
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
    let groups: Vec<Scheduled> = (0..3).map(scheduled).collect();
    let gates: Vec<Gate> = (0..3).map(|_| Gate::default()).collect();
    let stop = Notify::new();
    let refs: Vec<&Gate> = gates.iter().collect();
    let schedule = Schedule::new(&groups, &refs, world, world, Duration::from_secs(1));
    tokio::join!(schedule.run(stop.notified()), async {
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
        events.iter().filter(|e| **e == Event::Looked).count()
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
        assert!(!world.events.take().contains(&Event::Looked));
        seconds(3).await;
        let events = world.events.take();
        let at = |event: &Event| events.iter().position(|e| e == event);
        let unread = at(&Event::Unread {
            contexts: vec!["y"],
        });
        assert!(
            unread.is_some() && unread < at(&Event::Looked),
            "{events:?}"
        );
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
