//! Forty groups while one source has more events than one turn after another can apply: what
//! the second turn gives those that have little to do, and that it takes nothing from others.
use super::failover_tests::Free;
use super::tests::active;
use super::*;
use crate::admission::{Admission, Admitted};
use crate::decide::{Member, RanMember, Reset};
use crate::places::Share;
use serde_json::json;
use tokio::sync::watch;

const SOURCES: [&str; 2] = ["catalog", "orders"];

struct Reader {
    name: &'static str,
    context: &'static str,
    source: usize,
    /// How long a pass takes that applies something.
    takes: Duration,
    position: Cell<i64>,
    /// The lease number under which it got there.
    token: Cell<i64>,
    /// How long each of its events waited until its pass ended.
    waits: RefCell<Vec<Duration>>,
    ran: Cell<Instant>,
    /// The longest time between two of its passes, or from the last one to the end.
    gap: Cell<Duration>,
}

fn readers() -> Vec<Reader> {
    let mut readers = Vec::new();
    let mut add = |count: usize, contexts: &[&'static str], source, takes| {
        for i in 0..count {
            readers.push(Reader {
                name: format!("reader-{}", readers.len()).leak(),
                context: contexts[i % contexts.len()],
                source,
                takes: Duration::from_millis(takes),
                position: Cell::new(5),
                token: Cell::new(1),
                waits: RefCell::default(),
                ran: Cell::new(Instant::now()),
                gap: Cell::default(),
            });
        }
    };
    add(6, &["catalog", "discovery"], 0, 4_000);
    let many = ["pricing", "inventory", "checkout", "ordering", "channels"];
    add(20, &many, 0, 500);
    add(
        14,
        &["payments", "settlement", "ordering", "identity"],
        1,
        200,
    );
    readers
}

struct Crowd<'a> {
    readers: &'a [Reader],
    shares: Vec<Option<Share>>,
    /// When each event was appended, by source.
    appended: RefCell<[Vec<Instant>; 2]>,
    admission: Admission<'a, Free>,
    token: Cell<i64>,
}

impl Crowd<'_> {
    fn head(&self, source: usize) -> i64 {
        5 + self.appended.borrow()[source].len() as i64
    }

    fn row(&self, group: &Group) -> Stored {
        let of = |reader: &&Reader| reader.name == group.projection;
        let reader = self.readers.iter().find(of).unwrap();
        let mut stored = active(reader.position.get());
        stored.members[0].token = Some(reader.token.get());
        stored
    }

    /// Applies a page, and counts how long each of its events waited.
    async fn pass(&self, reader: &Reader) -> Ran {
        let from = reader.position.get();
        let to = self.head(reader.source).min(from + PAGE);
        let quick = Duration::from_millis(20);
        sleep(if to > from { reader.takes } else { quick }).await;
        let now = Instant::now();
        let appended = &self.appended.borrow()[reader.source];
        let applied = appended[(from - 5) as usize..(to - 5) as usize].iter();
        reader
            .waits
            .borrow_mut()
            .extend(applied.map(|at| now - *at));
        let gap = now - reader.ran.replace(now);
        reader.gap.set(gap.max(reader.gap.get()));
        let token = self.token.get() + 1;
        self.token.set(token);
        if to > from {
            reader.position.set(to);
            reader.token.set(token);
        }
        Ran {
            owner: "native-1".into(),
            token,
            members: vec![Some(RanMember {
                checkpoint: to,
                processed: (to - from).unsigned_abs(),
            })],
            waits: false,
        }
    }
}

impl Store for Crowd<'_> {
    async fn tick(&self, context: &str, groups: &[&Group]) -> Result<ContextRows, Failure> {
        let source = SOURCES.iter().position(|name| *name == context);
        Ok(ContextRows {
            taken: source.map_or(0, |source| self.head(source)),
            groups: groups.iter().map(|group| self.row(group)).collect(),
        })
    }
    async fn stored(&self, group: &Group) -> Result<Stored, Failure> {
        sleep(Duration::from_millis(10)).await;
        Ok(self.row(group))
    }
    async fn head(&self, source: &str, _: Duration) -> Result<Option<i64>, Failure> {
        let source = SOURCES.iter().position(|name| *name == source).unwrap();
        Ok(Some(self.head(source)))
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
        let last = (after < through).then(|| ("item".to_owned(), through));
        Ok(Recent::new(after, through, last))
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

impl Host for Crowd<'_> {
    async fn run(&self, i: usize) -> RunReply {
        let (reader, places) = (&self.readers[i], self.admission.places());
        places.asks(reader.name, self.shares[i].as_ref());
        match self.admission.pass(reader.name, self.pass(reader)).await {
            Admitted::Ran(ran) => RunReply::Ran(ran),
            _ => RunReply::Contended,
        }
    }
    async fn recover(&self, _: usize) -> StepReply {
        unreachable!("nothing is rebuilt")
    }
    fn refuses(&self, _: usize) -> Option<Cause> {
        None
    }
    fn due(&self, i: usize) -> u64 {
        self.admission.places().due(self.readers[i].name)
    }
    fn over(&self, i: usize, waits: bool) {
        self.admission.places().over(self.readers[i].name, waits);
    }
    fn report(&self, event: Event) {
        assert!(!matches!(event, Event::Failed { .. }), "{event:?}");
    }
}

fn scheduled(reader: &Reader, share: Option<Share>) -> Scheduled {
    let (name, context, source) = (reader.name, reader.context, SOURCES[reader.source]);
    let group = Group {
        context,
        projection: name,
        revision: 2,
        reset: Reset::Truncate,
        members: vec![Member {
            checkpoint: name,
            source,
            event_types: &["item"],
            cascade_budget: 0,
        }],
        awaits: &[],
    };
    let status = json!({
        "projectionName": name, "targetContextName": context, "projectionRevision": 2,
        "subscriptions": [{
            "checkpointKey": name, "sourceContextName": source,
            "targetContextName": context, "projectionName": name,
        }],
    });
    let template = Template::new(&group, status).unwrap();
    Scheduled {
        group,
        template,
        share,
    }
}

/// Ten minutes with so many events of the catalog a second and one order every so many seconds.
/// `wide`: the first reader needs so many sessions that none can pass beside it.
async fn crowd(may: Beside, rate: usize, every: usize, wide: bool) -> Vec<Reader> {
    let readers = readers();
    let share = |(i, reader): (usize, &Reader)| {
        (may != Beside::None).then(|| Share {
            holds: vec![reader.context],
            sessions: if wide && i == 0 { 6 } else { 3 },
        })
    };
    let shares: Vec<_> = readers.iter().enumerate().map(share).collect();
    let pairs = readers.iter().zip(&shares);
    let groups: Vec<_> = pairs
        .map(|(r, share)| scheduled(r, share.clone()))
        .collect();
    let stop = watch::Sender::new(false);
    let crowd = Crowd {
        readers: &readers,
        shares,
        appended: RefCell::default(),
        admission: Admission::new(&Free, "worker-1".into(), "runner", stop.subscribe()),
        token: Cell::new(1),
    };
    let gates: Vec<Gate> = groups.iter().map(|_| Gate::default()).collect();
    let gates: Vec<&Gate> = gates.iter().collect();
    let poll = Duration::from_secs(1);
    let schedule = Schedule::new(&groups, &gates, &crowd, &crowd, poll, may);
    let script = async {
        for quarter in 0..2_400 {
            sleep(Duration::from_millis(250)).await;
            let mut appended = crowd.appended.borrow_mut();
            appended[0].extend((0..rate / 4).map(|_| Instant::now()));
            if quarter % (4 * every) == 0 {
                appended[1].push(Instant::now());
            }
        }
    };
    tokio::select! {
        biased;
        () = script => {}
        () = schedule.run(std::future::pending()) => unreachable!(),
    }
    drop((crowd, groups));
    for reader in &readers {
        let last = reader.ran.get().elapsed();
        reader.gap.set(last.max(reader.gap.get()));
    }
    readers
}

/// How long nine of ten events of a source waited at most.
fn p90(readers: &[Reader], source: usize) -> f64 {
    let of = readers.iter().filter(|reader| reader.source == source);
    let mut waits: Vec<_> = of
        .flat_map(|reader| reader.waits.borrow().clone())
        .collect();
    waits.sort_unstable();
    waits[waits.len() * 9 / 10].as_secs_f64()
}

fn of(readers: &[Reader], slow: bool) -> impl Iterator<Item = &Reader> {
    let of = move |reader: &&Reader| (reader.takes >= LONG_TURN) == slow;
    readers.iter().filter(of)
}

fn gap(readers: &[Reader], slow: bool) -> f64 {
    let gaps = of(readers, slow).map(|reader| reader.gap.get().as_secs_f64());
    gaps.fold(0.0, f64::max)
}

fn applied(readers: &[Reader], slow: bool) -> i64 {
    of(readers, slow)
        .map(|reader| reader.position.get() - 5)
        .sum()
}

fn told(readers: &[Reader]) -> String {
    let by = [true, false].map(|slow| (gap(readers, slow), applied(readers, slow)));
    format!("orders {:.1} s, {by:?}", p90(readers, 1))
}

#[tokio::test(start_paused = true)]
async fn the_second_turn_shortens_the_waits_of_small_groups_and_lengthens_nobodys() {
    let one = crowd(Beside::None, 4, 2, false).await;
    let small = crowd(Beside::Small, 4, 2, false).await;
    println!("one: {}\nsmall: {}", told(&one), told(&small));
    assert!(p90(&small, 1) < p90(&one, 1) / 2.0);
    for slow in [true, false] {
        assert!(applied(&small, slow) >= applied(&one, slow));
        assert!(gap(&small, slow) <= gap(&one, slow));
    }
}

/// With more events than either can apply, every group has a page to do all the time.
#[tokio::test(start_paused = true)]
async fn two_long_passes_beside_each_other_apply_more_and_keep_nobody_waiting_longer() {
    for (every, wide, percent) in [
        // Not twice as much: after ten seconds both turns end once, for the jobs and for
        // another worker.
        (10, false, 125),
        (10, true, 110),
        // The groups that read the orders fill the second turn, so no long pass gets it.
        (2, false, 100),
        (2, true, 100),
    ] {
        let small = crowd(Beside::Small, 20, every, wide).await;
        let any = crowd(Beside::Any, 20, every, wide).await;
        let case = format!("every {every}, {wide}");
        println!("{case}\nsmall: {}\nany: {}", told(&small), told(&any));
        let most = |readers: &[Reader]| applied(readers, true) + applied(readers, false);
        assert!(most(&any) * 100 >= most(&small) * percent, "{case}");
        // With both turns full neither mode is ahead by more than chance.
        let most = if every == 2 { 1.05 } else { 1.0 };
        assert!(p90(&any, 1) <= p90(&small, 1) * most, "{case}");
        for slow in [true, false] {
            assert!(gap(&any, slow) <= gap(&small, slow) * most, "{case}");
        }
    }
}
