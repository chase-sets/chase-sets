use super::*;
use std::cell::{Cell, RefCell};
use tokio::time::Instant;

#[derive(Default)]
struct Fake {
    held: Cell<bool>,
    elsewhere: Cell<bool>,
    starting: Cell<bool>,
    slow: Cell<bool>,
    unread: Cell<bool>,
    lost: Cell<bool>,
    log: RefCell<Vec<String>>,
}
impl Leases for Fake {
    type Held = u32;
    type Error = ();
    async fn acquire(&self, name: &str, owner: &str, _: u64) -> Result<Option<u32>, ()> {
        assert!(!self.held.get(), "two passes at once");
        if self.unread.get() {
            return Err(());
        }
        self.log
            .borrow_mut()
            .push(format!("acquire {name} {owner}"));
        if self.slow.get() {
            sleep(Duration::from_secs(2)).await;
        }
        self.held.set(!self.elsewhere.get());
        Ok((!self.elsewhere.get()).then_some(7))
    }
    async fn renew(&self, held: &u32, _: u64) -> Result<bool, ()> {
        self.log.borrow_mut().push(format!("renew {held}"));
        Ok(!self.lost.get())
    }
    async fn release(&self, held: u32) -> Result<(), ()> {
        self.held.set(false);
        self.log.borrow_mut().push(format!("release {held}"));
        Ok(())
    }
    async fn held_by_other(&self, name: &str, _: &str) -> Result<bool, ()> {
        assert_eq!(name, "projection-host-admission-wait:discovery.category");
        Ok(self.starting.get())
    }
}

fn admission(leases: &Fake) -> Admission<'_, Fake> {
    stoppable(leases, &watch::Sender::new(false))
}

fn stoppable<'a>(leases: &'a Fake, stop: &watch::Sender<bool>) -> Admission<'a, Fake> {
    Admission::new(
        leases,
        "worker-1".into(),
        "discovery.category",
        stop.subscribe(),
    )
}

#[tokio::test(start_paused = true)]
async fn a_pass_holds_renews_and_gives_back_the_workers_lease() {
    let leases = Fake::default();
    let ran = admission(&leases)
        .pass("cart", sleep(Duration::from_secs(25)))
        .await;
    assert_eq!(ran, Admitted::Ran(()));
    assert_eq!(
        *leases.log.borrow(),
        [
            "acquire projection-host-admission:discovery.category worker-1",
            "renew 7",
            "renew 7",
            "release 7"
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn passes_take_turns_in_arrival_order() {
    let leases = Fake::default();
    let admission = &admission(&leases);
    let order = &RefCell::new(Vec::new());
    let pass = |name: &'static str| async move {
        admission
            .pass(name, async {
                sleep(Duration::from_secs(5)).await;
                order.borrow_mut().push(name);
            })
            .await
    };
    let ran = tokio::join!(pass("a"), pass("b"), pass("c"));
    assert_eq!(
        ran,
        (Admitted::Ran(()), Admitted::Ran(()), Admitted::Ran(()))
    );
    assert_eq!(*order.borrow(), ["a", "b", "c"]);
}

#[tokio::test(start_paused = true)]
async fn a_pass_waits_no_longer_than_its_caller_can() {
    let leases = Fake::default();
    let admission = admission(&leases);
    let began = Instant::now();
    let (long, short) = tokio::join!(
        admission.pass("long", sleep(Duration::from_secs(100))),
        async {
            let ran = admission.pass("short", async {}).await;
            (ran, began.elapsed())
        }
    );
    assert_eq!(long, Admitted::Ran(()));
    assert_eq!(short, (Admitted::Elsewhere, TURN_WAIT));
}

#[tokio::test(start_paused = true)]
async fn another_workers_pass_or_start_goes_first() {
    let leases = Fake::default();
    let admission = admission(&leases);
    async fn never() {
        panic!("ran without admission")
    }
    leases.elsewhere.set(true);
    assert_eq!(admission.pass("cart", never()).await, Admitted::Elsewhere);
    leases.elsewhere.set(false);
    leases.starting.set(true);
    assert_eq!(admission.pass("cart", never()).await, Admitted::Elsewhere);
    leases.starting.set(false);
    leases.unread.set(true);
    assert_eq!(admission.pass("cart", never()).await, Admitted::Unread);
    leases.unread.set(false);
    assert_eq!(admission.pass("cart", async { 3 }).await, Admitted::Ran(3));
}

#[tokio::test(start_paused = true)]
async fn a_pass_finishes_after_its_lease_is_lost() {
    let leases = Fake::default();
    leases.lost.set(true);
    let ran = admission(&leases)
        .pass("cart", sleep(Duration::from_secs(40)))
        .await;
    assert_eq!(ran, Admitted::Ran(()));
    let log = leases.log.borrow();
    let renewals = log.iter().filter(|line| line.starts_with("renew"));
    assert_eq!(renewals.count(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_host_that_stops_ends_its_pass_and_begins_none_that_waits() {
    let leases = Fake::default();
    let stop = watch::Sender::new(false);
    let admission = stoppable(&leases, &stop);
    let began = Instant::now();
    let waiting = async {
        sleep(Duration::from_secs(1)).await;
        let ran = admission
            .pass("waits", async { panic!("began after the stop") })
            .await;
        (ran, began.elapsed())
    };
    let (running, waited, ()) = tokio::join!(
        admission.pass("runs", sleep(Duration::from_secs(30))),
        waiting,
        async {
            sleep(Duration::from_secs(5)).await;
            stop.send_replace(true);
        }
    );
    assert_eq!(running, Admitted::Ran(()));
    assert_eq!(began.elapsed(), Duration::from_secs(30));
    assert_eq!(waited, (Admitted::Stopped, Duration::from_secs(5)));
    assert!(!leases.held.get());
}

#[tokio::test(start_paused = true)]
async fn a_lease_that_arrives_after_the_stop_is_given_back_unused() {
    let leases = Fake::default();
    leases.slow.set(true);
    let stop = watch::Sender::new(false);
    let admission = stoppable(&leases, &stop);
    let (ran, ()) = tokio::join!(
        admission.pass("cart", async { panic!("began after the stop") }),
        async {
            sleep(Duration::from_secs(1)).await;
            stop.send_replace(true);
        }
    );
    assert_eq!(ran, Admitted::<()>::Stopped);
    assert!(!leases.held.get());
    assert!(leases.log.borrow().contains(&"release 7".to_owned()));
}

/// The order in which each pass that asks at a given second runs, and for how long.
async fn order(asks: &[(&'static str, u64, u64)]) -> Vec<&'static str> {
    let leases = Fake::default();
    let admission = &admission(&leases);
    let order = &RefCell::new(Vec::new());
    let ask = |(name, at, takes): (&'static str, u64, u64)| async move {
        sleep(Duration::from_secs(at)).await;
        let work = async {
            order.borrow_mut().push(name);
            sleep(Duration::from_secs(takes)).await;
        };
        admission.pass(name, work).await;
    };
    let mut asking: Vec<_> = asks.iter().map(|asked| Box::pin(ask(*asked))).collect();
    std::future::poll_fn(|cx| {
        asking.retain_mut(|ask| ask.as_mut().poll(cx).is_pending());
        match asking.is_empty() {
            true => std::task::Poll::Ready(()),
            false => std::task::Poll::Pending,
        }
    })
    .await;
    order.take()
}

#[tokio::test(start_paused = true)]
async fn a_wait_that_ends_without_a_turn_keeps_its_place() {
    let ran = order(&[
        ("long", 0, 50),
        // Until second 46.
        ("early", 1, 1),
        ("late", 2, 1),
        ("later", 45, 1),
        ("late", 48, 1),
        ("early", 49, 1),
        // Having had its turn, it is the last to arrive.
        ("long", 51, 1),
        ("last", 51, 1),
    ])
    .await;
    assert_eq!(ran, ["long", "early", "late", "later", "long", "last"]);
}

#[tokio::test(start_paused = true)]
async fn a_group_that_fell_due_first_goes_first_once_the_schedule_gets_to_it() {
    let leases = Fake::default();
    let admission = &admission(&leases);
    let places = admission.places();
    let began = Instant::now();
    let job = async || {
        let ran = admission.pass("job", async { began.elapsed() }).await;
        let Admitted::Ran(at) = ran else {
            panic!("{ran:?}")
        };
        at.as_millis()
    };
    // Its reads take a moment.
    let place = places.due("cart");
    let (cart, at) = tokio::join!(
        async {
            sleep(Duration::from_millis(300)).await;
            admission.pass("cart", sleep(Duration::from_secs(5))).await
        },
        job()
    );
    assert_eq!((cart, at), (Admitted::Ran(()), 5_300));
    // Nobody waits long for one that does not ask, or at all for one that needs no pass.
    assert!(places.due("cart") > place, "it had its turn");
    assert_eq!(job().await, 7_300);
    let turn_ends = async {
        sleep(Duration::from_millis(100)).await;
        places.over("cart", false);
    };
    assert_eq!(tokio::join!(job(), turn_ends).0, 7_400);
    // One that came first is not held back.
    let running = admission.pass("other", sleep(Duration::from_secs(1)));
    let falls_due = async {
        sleep(Duration::from_millis(500)).await;
        places.due("cart");
    };
    assert_eq!(tokio::join!(running, job(), falls_due).1, 8_400);
}

#[tokio::test(start_paused = true)]
async fn the_first_turns_are_in_the_order_the_groups_are_named_in() {
    let leases = Fake::default();
    let admission = &admission(&leases);
    let places = admission.places();
    let began = Instant::now();
    places.expect("cart");
    places.expect("search");
    // One that is named and not due yet holds nobody up.
    let job = admission.pass("job", async { began.elapsed() }).await;
    assert_eq!(job, Admitted::Ran(Duration::ZERO));
    // Its database answers last.
    let search = places.due("search");
    let cart = places.due("cart");
    assert!(cart < search);
    // From then on they are in line like any other.
    places.over("cart", false);
    assert!(places.due("cart") > search);
}

#[tokio::test(start_paused = true)]
async fn a_turn_without_the_lease_keeps_its_place_too() {
    let leases = Fake::default();
    let admission = &admission(&leases);
    let first = admission.places().due("cart");
    leases.elsewhere.set(true);
    let ran = admission.pass("cart", async {}).await;
    assert_eq!(ran, Admitted::Elsewhere);
    admission.places().over("cart", true);
    assert_eq!(admission.places().due("cart"), first);
    leases.elsewhere.set(false);
    assert_eq!(admission.pass("cart", async {}).await, Admitted::Ran(()));
    admission.places().over("cart", false);
    assert!(admission.places().due("cart") > first);
}
