//! After a database failover every group rebuilds at once. The schedule takes one turn at a
//! time, but each of its groups must have its place among the jobs and wakes that the host
//! runs too.
use super::tests::{active, crashed};
use super::*;
use crate::admission::{Admission, Admitted, Leases};
use crate::decide::{Member, RanMember, Reset};
use serde_json::json;
use tokio::sync::watch;

pub(super) struct Free;

impl Leases for Free {
    type Held = ();
    type Error = ();
    async fn acquire(&self, _: &str, _: &str, _: u64) -> Result<Option<()>, ()> {
        sleep(Duration::from_millis(2)).await;
        Ok(Some(()))
    }
    async fn renew(&self, (): &(), _: u64) -> Result<bool, ()> {
        Ok(true)
    }
    async fn release(&self, (): ()) -> Result<(), ()> {
        sleep(Duration::from_millis(2)).await;
        Ok(())
    }
    async fn held_by_other(&self, _: [&str; 2], _: &str) -> Result<Option<i64>, ()> {
        Ok(None)
    }
}

/// A group that is rebuilt in so many steps of so many seconds.
struct Rebuild {
    name: &'static str,
    takes: Duration,
    /// None when no step of it ever has the time.
    left: Cell<Option<u32>>,
    steps: Cell<u32>,
    done: Cell<Option<Duration>>,
    /// The groups whose checkpoints its handlers wait for.
    awaits: &'static [&'static str],
}

struct Storm<'a> {
    began: Instant,
    groups: &'a [Rebuild],
    admission: Admission<'a, Free>,
    token: Cell<i64>,
}

impl Storm<'_> {
    fn next_token(&self) -> i64 {
        self.token.set(self.token.get() + 1);
        self.token.get()
    }

    fn row(&self, group: &Group) -> Stored {
        let of = |rebuild: &&Rebuild| rebuild.name == group.projection;
        let rebuild = self.groups.iter().find(of).unwrap();
        match rebuild.left.get() {
            Some(0) => active(5),
            _ => crashed(),
        }
    }
}

impl Store for Storm<'_> {
    async fn tick(&self, _: &str, groups: &[&Group]) -> Result<ContextRows, Failure> {
        Ok(ContextRows {
            taken: 5,
            groups: groups.iter().map(|group| self.row(group)).collect(),
        })
    }
    async fn stored(&self, group: &Group) -> Result<Stored, Failure> {
        sleep(Duration::from_millis(20)).await;
        Ok(self.row(group))
    }
    async fn head(&self, _: &str, _: Duration) -> Result<Option<i64>, Failure> {
        sleep(Duration::from_millis(20)).await;
        Ok(Some(5))
    }
    async fn restore_zero_marker(&self, _: &Group, _: usize) -> Result<(), Failure> {
        Ok(())
    }
    async fn lease_held(&self, _: &Group) -> Result<bool, Failure> {
        Ok(false)
    }
    async fn publish(&self, _: &Receipt<'_>) -> Result<bool, Failure> {
        Ok(true)
    }
    async fn publish_held_open(&self, _: &Group, _: &Stored, _: &Value) -> Result<(), Failure> {
        Ok(())
    }
    async fn record_ready(&self, _: &Group, _: usize, _: i64) -> Result<(), Failure> {
        Ok(())
    }
    async fn clear_ready(&self, _: &Group) -> Result<(), Failure> {
        Ok(())
    }
    async fn recent(&self, _: &str, after: i64, through: i64) -> Result<Recent, Failure> {
        Ok(Recent::new(after, through, []))
    }
    async fn advance(
        &self,
        _: &Group,
        _: &Stored,
        _: &Stored,
        _: &Value,
    ) -> Result<Advance, Failure> {
        Err(Cause::Refused.into())
    }
}

impl Host for Storm<'_> {
    async fn run(&self, i: usize) -> RunReply {
        self.admission.places().asks(self.groups[i].name, None);
        let work = sleep(Duration::from_millis(10));
        match self.admission.pass(self.groups[i].name, work).await {
            Admitted::Ran(()) => RunReply::Ran(Ran {
                owner: "native-1".into(),
                token: self.next_token(),
                members: vec![Some(RanMember {
                    checkpoint: 5,
                    processed: 0,
                })],
                waits: false,
            }),
            _ => RunReply::Contended,
        }
    }
    async fn recover(&self, i: usize) -> StepReply {
        let group = &self.groups[i];
        self.admission.places().asks(group.name, None);
        let ran = self.admission.pass(group.name, sleep(group.takes)).await;
        if ran != Admitted::Ran(()) {
            return StepReply::Contended;
        }
        let first = group.steps.replace(group.steps.get() + 1) == 0;
        let Some(left) = group.left.get() else {
            return StepReply::Failed(Cause::Overrun);
        };
        group.left.set(Some(left - 1));
        let step = match left - 1 {
            0 => {
                group.done.set(Some(self.began.elapsed()));
                Step::Completed
            }
            _ if first => Step::Reset,
            _ => Step::Replayed,
        };
        StepReply::Stepped {
            token: self.next_token(),
            step,
        }
    }
    fn refuses(&self, _: usize) -> Option<Cause> {
        None
    }
    fn due(&self, i: usize) -> u64 {
        self.admission.places().due(self.groups[i].name)
    }
    fn over(&self, i: usize, waits: bool) {
        self.admission.places().over(self.groups[i].name, waits);
    }
    fn report(&self, event: Event) {
        let failed = match &event {
            Event::Recovery {
                group,
                outcome: Recovery::Failed(why),
            } => self.groups[*group].left.get().is_some() || *why != STEP_OVERRAN,
            Event::Failed { .. } => true,
            _ => false,
        };
        assert!(!failed, "{event:?}");
    }
}

fn scheduled(rebuild: &Rebuild) -> Scheduled {
    let name = rebuild.name;
    let group = Group {
        context: "x",
        projection: name,
        revision: 2,
        reset: Reset::Truncate,
        members: vec![Member {
            checkpoint: name,
            source: "one",
            event_types: &["item"],
            cascade_budget: 0,
        }],
        awaits: rebuild.awaits,
    };
    let status = json!({
        "projectionName": name, "targetContextName": "x", "projectionRevision": 2,
        "subscriptions": [{
            "checkpointKey": name, "sourceContextName": "one",
            "targetContextName": "x", "projectionName": name,
        }],
    });
    let template = Template::new(&group, status).unwrap();
    Scheduled {
        group,
        template,
        share: None,
    }
}

fn rebuild(name: String, steps: Option<u32>, takes: u64) -> Rebuild {
    Rebuild {
        name: name.leak(),
        takes: Duration::from_secs(takes),
        left: Cell::new(steps),
        steps: Cell::default(),
        done: Cell::default(),
        awaits: &[],
    }
}

/// A host that starts now.
fn storm<'a>(groups: &'a [Rebuild], stop: &watch::Sender<bool>) -> Storm<'a> {
    Storm {
        began: Instant::now(),
        groups,
        admission: Admission::new(&Free, "worker-1".into(), "runner", stop.subscribe()),
        token: Cell::new(1),
    }
}

/// Four rebuilds of twelve 20 s steps start ahead of 35 that need one second each, beside
/// three jobs of 20 s that are due again at once: the pumps' own test, and the jobs. Some of
/// both wait for the checkpoint of a long one that falls due after others.
#[tokio::test(start_paused = true)]
async fn every_group_rebuilds_in_turn_beside_jobs_that_are_always_due() {
    let long = (0..4).map(|i| rebuild(format!("long-{i}"), Some(12), 20));
    let short = (0..35).map(|i| rebuild(format!("short-{i}"), Some(1), 1));
    let mut rebuilds: Vec<Rebuild> = long.chain(short).collect();
    rebuilds[0].awaits = &["long-2"];
    for short in &mut rebuilds[4..10] {
        short.awaits = &["long-3"];
    }
    let stop = watch::Sender::new(false);
    let storm = storm(&rebuilds, &stop);
    let groups: Vec<Scheduled> = storm.groups.iter().map(scheduled).collect();
    let gates: Vec<Gate> = groups.iter().map(|_| Gate::default()).collect();
    let gates: Vec<&Gate> = gates.iter().collect();
    let schedule = Schedule::new(
        &groups,
        &gates,
        &storm,
        &storm,
        Duration::from_secs(1),
        Beside::None,
    );
    let served: [Cell<u32>; 3] = Default::default();
    let job = async |i: usize| -> () {
        loop {
            let name = format!("job:{i}");
            let ran = storm.admission.pass(&name, sleep(Duration::from_secs(20)));
            if ran.await == Admitted::Ran(()) {
                served[i].set(served[i].get() + 1);
            }
            sleep(Duration::from_millis(100)).await;
        }
    };
    let (long, short) = storm.groups.split_at(4);
    let steps = || long.iter().map(|g| g.steps.get()).collect::<Vec<_>>();
    let script = async {
        // A first turn of 20 s for each job and each long rebuild, then the short ones.
        sleep(Duration::from_secs(200)).await;
        let waiting = short.iter().filter(|g| g.done.get().is_none());
        assert_eq!(waiting.map(|g| g.name).collect::<Vec<_>>(), [""; 0]);
        assert!(steps().iter().all(|n| (1..=2).contains(n)), "{:?}", steps());
        // The long ones share the host with each other and the jobs, one turn each.
        sleep(Duration::from_secs(800)).await;
        let turns = served.iter().map(Cell::get).chain(steps());
        let turns: Vec<u32> = turns.collect();
        let (most, least) = (turns.iter().max().unwrap(), turns.iter().min().unwrap());
        assert!(most - least <= 1 && *least >= 5, "{turns:?}");
        sleep(Duration::from_secs(900)).await;
        assert!(long.iter().all(|g| g.done.get().is_some()), "{:?}", steps());
    };
    tokio::select! {
        biased;
        () = script => {}
        () = schedule.run(std::future::pending()) => unreachable!(),
        () = job(0) => unreachable!(),
        () = job(1) => unreachable!(),
        () = job(2) => unreachable!(),
    }
}

/// Places and back-off live as long as the host, so each new one begins with the first
/// group again. A step that runs out of time therefore must not end it: that would keep
/// every group behind it from ever having a turn.
#[tokio::test(start_paused = true)]
async fn a_step_that_never_has_the_time_starves_nobody_though_the_host_is_started_again() {
    let ahead = (0..20).map(|i| rebuild(format!("ahead-{i}"), Some(3), 5));
    let behind = (0..19).map(|i| rebuild(format!("behind-{i}"), Some(3), 5));
    let endless = rebuild("endless".into(), None, 40);
    let rebuilds: Vec<Rebuild> = ahead.chain([endless]).chain(behind).collect();
    let groups: Vec<Scheduled> = rebuilds.iter().map(scheduled).collect();
    let stop = watch::Sender::new(false);
    // Released twice while the rebuilds go on, each time in the middle of a step.
    for life in [160, 160, 1_000] {
        let storm = storm(&rebuilds, &stop);
        let gates: Vec<Gate> = groups.iter().map(|_| Gate::default()).collect();
        let gates: Vec<&Gate> = gates.iter().collect();
        let schedule = Schedule::new(
            &groups,
            &gates,
            &storm,
            &storm,
            Duration::from_secs(1),
            Beside::None,
        );
        tokio::select! {
            biased;
            () = sleep(Duration::from_secs(life)) => {}
            () = schedule.run(std::future::pending()) => unreachable!(),
        }
    }
    let unfinished = rebuilds.iter().filter(|g| g.done.get().is_none());
    assert_eq!(unfinished.map(|g| g.name).collect::<Vec<_>>(), ["endless"]);
    // It backs off, so that it does not take the time of the others.
    let turns = rebuilds[20].steps.get();
    assert!((3..=15).contains(&turns), "{turns}");
}
