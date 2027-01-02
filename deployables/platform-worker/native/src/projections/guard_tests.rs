use super::*;
use crate::reach::tests::{Fake, Turns};
use tokio::{sync::watch, time::sleep};

#[derive(Debug, PartialEq, Eq)]
struct Pass(u64);

impl Line for Pass {
    fn line(self) -> String {
        String::new()
    }

    fn processed(&self) -> u64 {
        self.0
    }
}

struct World {
    stop: watch::Sender<bool>,
    turns: Turns,
    catalog: Fake,
    ordering: Fake,
}

impl World {
    fn new() -> Self {
        Self {
            stop: watch::Sender::new(false),
            turns: Turns::default(),
            catalog: Fake::answering(true),
            ordering: Fake::answering(true),
        }
    }

    async fn guard(&self) -> Guard<'_, Turns, Fake> {
        let databases = [
            ("catalog", self.catalog.clone()),
            ("ordering", self.ordering.clone()),
        ];
        let guard = Guard {
            admission: self.turns.admission(&self.stop),
            long: self.turns.admission(&self.stop),
            deliveries: self.turns.admission(&self.stop),
            promotions: [(); 2].map(|()| self.turns.admission(&self.stop)),
            reach: Reach::new(databases),
            told: Told::default(),
        };
        guard.reach.check_all(Instant::now() + CHECK_LIMIT).await;
        guard
    }
}

fn guarded<'g, 'a>(guard: &'g Guard<'a, Turns, Fake>) -> Guarded<'g, 'a, Turns, Fake> {
    Guarded {
        guard: Some(guard),
        group: Some("cart"),
        asker: "cart".into(),
        uses: vec!["catalog", "ordering"],
    }
}

#[tokio::test(start_paused = true)]
async fn a_pass_runs_admitted_and_is_told() {
    let world = World::new();
    let guard = world.guard().await;
    let cart = guarded(&guard);
    let mut told = guard.told.open();
    let done = cart
        .pass(async {
            sleep(Duration::from_millis(40)).await;
            Ok(Some(Pass(3)))
        })
        .await;
    assert_eq!(done, Ok(Some(Pass(3))));
    assert_eq!(world.turns.taken.borrow().len(), 1);
    assert_eq!(told.recv().await, Some(wire::ran("cart", "applied", 40, 3)));
    // A step is none.
    assert_eq!(cart.step(async { Ok(Some(())) }).await, Ok(Some(())));
    assert_eq!(
        cart.pass::<Pass>(async { Err(Error::Handler) }).await,
        Err(Error::Handler)
    );
    assert_eq!(told.recv().await, Some(wire::ran("cart", "failed", 0, 0)));
    assert_eq!(world.catalog.asked(), 1, "another failure asks no database");
    guard.told.close();
    assert_eq!(told.recv().await, None);
}

#[tokio::test(start_paused = true)]
async fn another_workers_turn_is_no_failure_and_an_unread_admission_is_one() {
    let world = World::new();
    let guard = world.guard().await;
    let cart = guarded(&guard);
    world.turns.elsewhere.set(true);
    let never = async || -> Result<Option<Pass>, Error> { panic!("ran") };
    assert_eq!(cart.pass(never()).await, Ok(None));
    world.turns.unread.set(true);
    assert_eq!(cart.pass(never()).await, Err(Error::Session));
    // A job the worker asks for has been admitted by it.
    let ran = async { Ok(Some(Pass(0))) };
    assert_eq!(cart.job(Admits::Worker, ran).await, Ok(Some(Pass(0))));
    // One the host's own schedule asks for needs its admission like the others.
    for admits in [
        Admits::Long,
        Admits::Deliveries,
        Admits::Promotion(0),
        Admits::Promotion(1),
    ] {
        assert_eq!(cart.job(admits, never()).await, Err(Error::Session));
    }
}

#[tokio::test(start_paused = true)]
async fn both_lanes_that_promote_work_beside_a_group_and_a_long_job_each_one_pass_at_a_time() {
    let world = World::new();
    let guard = world.guard().await;
    let job = guarded(&guard);
    let pass = |admits| {
        let work = async {
            sleep(Duration::from_secs(10)).await;
            Ok(Some(Pass(1)))
        };
        job.job(admits, work)
    };
    let began = Instant::now();
    let (group, long) = (pass(Admits::Turns), pass(Admits::Long));
    let (first, second) = (pass(Admits::Promotion(0)), pass(Admits::Promotion(1)));
    let ran = tokio::join!(group, long, first, second);
    let one = Ok(Some(Pass(1)));
    assert_eq!([&ran.0, &ran.1, &ran.2, &ran.3], [&one; 4]);
    assert_eq!(began.elapsed(), Duration::from_secs(10));
    let (again, next) = (pass(Admits::Promotion(1)), pass(Admits::Promotion(1)));
    let _ = tokio::join!(again, next);
    assert_eq!(began.elapsed(), Duration::from_secs(30));
}

#[tokio::test(start_paused = true)]
async fn a_pass_that_a_database_refuses_is_no_failure_and_the_next_does_not_run() {
    let world = World::new();
    let guard = world.guard().await;
    let cart = guarded(&guard);
    // Its databases answer, so it failed for another reason.
    let failed = cart.pass::<Pass>(async { Err(Error::Session) }).await;
    assert_eq!(failed, Err(Error::Session));
    for error in [Error::Session, Error::Source, Error::Identity] {
        world.ordering.0.0.set(true);
        let soon = Instant::now() + CHECK_LIMIT;
        assert!(!guard.reach.check(&["ordering"], soon).await);
        world.ordering.0.0.set(false);
        assert_eq!(cart.pass::<Pass>(async { Err(error) }).await, Ok(None));
    }
    assert!(guard.reach.refuses(&["ordering"]));
    let asked = world.turns.taken.borrow().len();
    let ran = cart.pass::<Pass>(async { panic!("ran") }).await;
    assert_eq!(ran, Ok(None));
    assert_eq!(
        world.turns.taken.borrow().len(),
        asked,
        "admitted for nothing"
    );
    // A group that does not use it goes on.
    let other = Guarded {
        uses: vec!["catalog"],
        ..guarded(&guard)
    };
    assert_eq!(
        other.pass(async { Ok(Some(Pass(1))) }).await,
        Ok(Some(Pass(1)))
    );
}

/// An uncertain end retires the host, whatever its databases answer.
#[tokio::test(start_paused = true)]
async fn a_pass_past_its_limit_stays_uncertain() {
    let world = World::new();
    let guard = world.guard().await;
    world.ordering.0.0.set(false);
    let cart = guarded(&guard);
    let late = cart.pass::<Pass>(std::future::pending()).await;
    assert_eq!(late, Err(Error::Drain));
    let none = Guarded::<Turns, Fake> {
        guard: None,
        group: None,
        asker: String::new(),
        uses: Vec::new(),
    };
    let late = none.pass::<Pass>(std::future::pending()).await;
    assert_eq!(late, Err(Error::Drain));
}

/// The worker gives a stopping host 85 s, which is one pass and little more.
#[tokio::test(start_paused = true)]
async fn a_host_that_stops_ends_its_pass_and_fails_those_that_wait() {
    let world = World::new();
    let guard = world.guard().await;
    let (cart, orders, job) = (guarded(&guard), guarded(&guard), guarded(&guard));
    let began = Instant::now();
    let running = cart.pass(async {
        sleep(Duration::from_secs(70)).await;
        Ok(Some(Pass(1)))
    });
    let waiting = async {
        let pass = orders.pass::<Pass>(async { panic!("began after the stop") });
        let step = job.step::<()>(async { panic!("began after the stop") });
        (tokio::join!(pass, step), began.elapsed())
    };
    let stop = async {
        sleep(Duration::from_secs(1)).await;
        world.stop.send_replace(true);
    };
    let (ran, waited, ()) = tokio::join!(running, waiting, stop);
    assert_eq!(ran, Ok(Some(Pass(1))));
    assert_eq!(began.elapsed(), Duration::from_secs(70));
    let failed = (Err(Error::Session), Err(Error::Session));
    assert_eq!(waited, (failed, Duration::from_secs(1)));
    assert_eq!(world.turns.given_back.get(), 1);
}
