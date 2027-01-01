use super::*;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use tokio::time::Instant;

#[derive(Default)]
pub(super) struct Fake {
    pub(super) held: Cell<bool>,
    elsewhere: Cell<bool>,
    starting: Cell<bool>,
    slow: Cell<bool>,
    unread: Cell<bool>,
    lost: Cell<bool>,
    pub(super) log: RefCell<Vec<String>>,
}
impl Leases for Fake {
    type Held = u32;
    type Error = ();
    async fn acquire(&self, name: &str, owner: &str, _: u64) -> Result<Option<u32>, ()> {
        if name.starts_with("projection-host-admission-wait:") {
            return Ok((!self.starting.get()).then_some(8));
        }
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
        if held == 8 {
            return Ok(());
        }
        self.held.set(false);
        self.log.borrow_mut().push(format!("release {held}"));
        Ok(())
    }
    async fn held_by_other(&self, names: [&str; 2], _: &str) -> Result<Option<i64>, ()> {
        let expected = [
            "projection-host-admission:discovery.category",
            "projection-host-admission-wait:discovery.category",
        ];
        assert_eq!(names, expected);
        Ok(self.starting.get().then_some(1))
    }
}

fn admission(leases: &Fake) -> Admission<'_, Fake> {
    stoppable(leases, &watch::Sender::new(false))
}

pub(super) fn stoppable<'a>(leases: &'a Fake, stop: &watch::Sender<bool>) -> Admission<'a, Fake> {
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
    let stop = watch::Sender::new(false);
    let admission = stoppable(&leases, &stop);
    async fn never() {
        panic!("ran without admission")
    }
    for blocks in [&leases.elsewhere, &leases.starting] {
        blocks.set(true);
        // Both waits together are no longer than one.
        let began = Instant::now();
        let (_, ran) = tokio::join!(
            admission.pass("first", never()),
            admission.pass("cart", never())
        );
        assert_eq!(ran, Admitted::Elsewhere);
        assert!(began.elapsed() < TURN_WAIT + Duration::from_secs(1));
        let ends = async {
            sleep(Duration::from_secs(3)).await;
            blocks.set(false);
        };
        let (ran, ()) = tokio::join!(admission.pass("cart", async { 2 }), ends);
        assert_eq!(ran, Admitted::Ran(2));
    }
    leases.unread.set(true);
    assert_eq!(admission.pass("cart", never()).await, Admitted::Unread);
    leases.unread.set(false);
    assert_eq!(admission.pass("cart", async { 3 }).await, Admitted::Ran(3));
    leases.elsewhere.set(true);
    let stops = async {
        sleep(Duration::from_secs(1)).await;
        stop.send_replace(true);
    };
    let (ran, ()) = tokio::join!(admission.pass("cart", never()), stops);
    assert_eq!(ran, Admitted::Stopped);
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

/// The leases of several workers' hosts.
#[derive(Default)]
struct Fleet {
    /// Who has each, under which number and until when.
    held: RefCell<BTreeMap<String, (String, i64, Instant)>>,
    taken: Cell<i64>,
    looks: Cell<u32>,
}
impl Fleet {
    fn holds(&self, name: &str) -> Option<(String, i64)> {
        let held = self.held.borrow();
        let (owner, number, until) = held.get(name)?;
        (Instant::now() < *until).then(|| (owner.clone(), *number))
    }
}
impl Leases for Fleet {
    type Held = String;
    type Error = ();
    async fn acquire(&self, name: &str, owner: &str, ttl_ms: u64) -> Result<Option<String>, ()> {
        sleep(Duration::from_millis(2)).await;
        if self.holds(name).is_some_and(|(holder, _)| holder != owner) {
            return Ok(None);
        }
        self.taken.set(self.taken.get() + 1);
        let until = Instant::now() + Duration::from_millis(ttl_ms);
        let held = (owner.to_owned(), self.taken.get(), until);
        self.held.borrow_mut().insert(name.to_owned(), held);
        Ok(Some(name.to_owned()))
    }
    async fn renew(&self, _: &String, _: u64) -> Result<bool, ()> {
        Ok(true)
    }
    async fn release(&self, name: String) -> Result<(), ()> {
        sleep(Duration::from_millis(2)).await;
        self.held.borrow_mut().remove(&name);
        Ok(())
    }
    async fn held_by_other(&self, names: [&str; 2], owner: &str) -> Result<Option<i64>, ()> {
        sleep(Duration::from_millis(2)).await;
        self.looks.set(self.looks.get() + 1);
        let held = names.iter().filter_map(|name| self.holds(name));
        let other = held.filter(|(holder, _)| holder != owner);
        Ok(other.map(|(_, number)| number).reduce(|a, b| a + b))
    }
}

/// After a start both workers have a round of passes, one right after another. Whoever is
/// first in a host's line must not find the other's pass under way each time it asks.
#[tokio::test(start_paused = true)]
async fn the_first_in_line_waits_for_another_workers_pass_to_end() {
    let leases = Fleet::default();
    let stop = watch::Sender::new(false);
    let host = |owner: &str| Admission::new(&leases, owner.into(), "runner", stop.subscribe());
    let (ours, other) = (host("worker-1"), host("worker-2"));
    // Of the short passes one more may begin first, but none of the long ones.
    for (takes, longest, looks) in [(100, 300, 20), (2_000, 6_300, 120), (10_000, 10_300, 100)] {
        let busy = async {
            loop {
                other
                    .pass("other", sleep(Duration::from_millis(takes)))
                    .await;
                // The reads after a pass and before the next.
                sleep(Duration::from_millis(30)).await;
            }
        };
        let asks = async {
            for _ in 0..20 {
                sleep(Duration::from_millis(37)).await;
                let asked = Instant::now();
                leases.looks.set(0);
                let ran = ours.pass("cart", async { asked.elapsed() }).await;
                let Admitted::Ran(waited) = ran else {
                    panic!("{ran:?}")
                };
                assert!(
                    waited <= Duration::from_millis(longest),
                    "{takes}: {waited:?}"
                );
                let looked = leases.looks.get();
                assert!(looked <= looks, "{takes}: {looked} looks");
            }
        };
        tokio::select! {
            () = asks => {}
            () = busy => unreachable!(),
        }
        leases.held.borrow_mut().clear();
    }
}

/// Two hosts with long passes hold each other back in turn. A third worker that starts gets
/// what holds both back before either of them has it again.
#[tokio::test(start_paused = true)]
async fn a_start_goes_before_the_passes_of_two_workers_that_wait_for_each_other() {
    let leases = Fleet::default();
    let stop = watch::Sender::new(false);
    let host = |owner: &str| Admission::new(&leases, owner.into(), "runner", stop.subscribe());
    let hosts = [host("worker-1"), host("worker-2")];
    let ran = [Cell::new(0u32), Cell::new(0u32)];
    let busy = async |i: usize| -> () {
        loop {
            let pass = hosts[i].pass("group", sleep(Duration::from_secs(20)));
            if pass.await == Admitted::Ran(()) {
                ran[i].set(ran[i].get() + 1);
            }
            sleep(Duration::from_millis(30)).await;
        }
    };
    let starts = async {
        sleep(Duration::from_secs(205)).await;
        let (a, b) = (ran[0].get(), ran[1].get());
        assert!(a + b >= 9 && a.abs_diff(b) <= 1, "{a} {b}");
        let began = Instant::now();
        let [name, waiting] = ["", "-wait"].map(|k| format!("projection-host-admission{k}:runner"));
        while leases.acquire(&name, "worker-3", TTL_MS).await == Ok(None) {
            let _ = leases.acquire(&waiting, "worker-3", 10_000).await;
            sleep(Duration::from_secs(2)).await;
        }
        assert!(
            began.elapsed() < Duration::from_secs(45),
            "{:?}",
            began.elapsed()
        );
    };
    tokio::select! {
        () = starts => {}
        () = busy(0) => unreachable!(),
        () = busy(1) => unreachable!(),
    }
}

#[tokio::test(start_paused = true)]
async fn the_lease_of_a_worker_that_died_is_free_once_it_expires() {
    let leases = Fleet::default();
    let stop = watch::Sender::new(false);
    let admission = Admission::new(&leases, "worker-1".into(), "runner", stop.subscribe());
    let began = Instant::now();
    let name = "projection-host-admission:runner";
    assert!(matches!(
        leases.acquire(name, "worker-2", TTL_MS).await,
        Ok(Some(_))
    ));
    // The group keeps its place, and asks again whenever its wait ends.
    while admission.pass("cart", async {}).await == Admitted::Elsewhere {
        sleep(Duration::from_secs(1)).await;
    }
    let (waited, ttl) = (began.elapsed(), Duration::from_millis(TTL_MS));
    let late = ttl + Duration::from_secs(1);
    assert!((ttl..late).contains(&waited), "{waited:?}");
    let looked = leases.looks.get();
    assert!(looked < 500, "{looked} looks");
    // Nothing holds the others back any longer.
    assert!(leases.held.borrow().is_empty());
}

/// The order in which each pass that asks at a given second runs, and for how long.
pub(super) async fn order(asks: &[(&'static str, u64, u64)]) -> Vec<&'static str> {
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

/// For a wake, the worker asks for a pass of a group that is due in the schedule too.
#[tokio::test(start_paused = true)]
async fn a_pass_the_worker_asks_for_does_not_make_the_schedule_wait_for_itself() {
    let leases = Fake::default();
    let admission = &admission(&leases);
    let places = admission.places();
    let began = Instant::now();
    places.due("cart");
    let wake = admission.pass("cart", sleep(Duration::from_secs(1)));
    let falls_due = async {
        sleep(Duration::from_millis(500)).await;
        places.due("search");
    };
    assert_eq!(tokio::join!(wake, falls_due).0, Admitted::Ran(()));
    // It asks for one group at a time, so the other cannot ask before this one's turn.
    places.asks("cart", None);
    let ran = admission.pass("cart", async { began.elapsed() }).await;
    assert_eq!(ran, Admitted::Ran(Duration::from_secs(1)));
    // What the worker asks for next is its own again, and lets the other go first.
    places.over("cart", false);
    let ran = admission.pass("cart", async { began.elapsed() }).await;
    assert_eq!(ran, Admitted::Ran(Duration::from_secs(3)));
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
