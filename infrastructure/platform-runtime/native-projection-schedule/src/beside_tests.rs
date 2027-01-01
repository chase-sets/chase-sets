//! Two passes under one lease.
use super::*;
use crate::places::Share;
use std::cell::Cell;

#[derive(Clone, Copy, PartialEq)]
enum Renewal {
    Kept,
    Lost,
    /// The control plane does not answer within the limit.
    Stalled,
}

/// One lease on a control plane, and who asked for what.
struct Plane {
    renewal: Cell<Renewal>,
    /// Another worker holds the lease that asks for a turn.
    waiting: Cell<bool>,
    unread: Cell<bool>,
    /// How many seconds it takes to say who else holds a lease.
    reads_for: Cell<u64>,
    held: Cell<bool>,
    began: Instant,
    /// When it was taken and given back, in seconds.
    log: RefCell<Vec<(&'static str, u64)>>,
}

impl Plane {
    fn new() -> Self {
        Self {
            renewal: Cell::new(Renewal::Kept),
            waiting: Cell::new(false),
            unread: Cell::new(false),
            reads_for: Cell::new(0),
            held: Cell::new(false),
            began: Instant::now(),
            log: RefCell::default(),
        }
    }

    fn at(&self) -> u64 {
        self.began.elapsed().as_secs()
    }
}

impl Leases for Plane {
    type Held = ();
    type Error = ();
    async fn acquire(&self, name: &str, _: &str, _: u64) -> Result<Option<()>, ()> {
        assert_eq!(name, "projection-host-admission:runner");
        assert!(!self.held.replace(true), "taken twice");
        self.log.borrow_mut().push(("taken", self.at()));
        Ok(Some(()))
    }
    async fn renew(&self, (): &(), _: u64) -> Result<bool, ()> {
        assert!(self.held.get(), "renewed after it was given back");
        match self.renewal.get() {
            Renewal::Kept => Ok(true),
            Renewal::Lost => Ok(false),
            Renewal::Stalled => {
                sleep(Duration::from_secs(5)).await;
                Err(())
            }
        }
    }
    async fn release(&self, (): ()) -> Result<(), ()> {
        assert!(self.held.replace(false), "given back twice");
        self.log.borrow_mut().push(("back", self.at()));
        Ok(())
    }
    async fn held_by_other(&self, _: [&str; 2], _: &str) -> Result<Option<i64>, ()> {
        sleep(Duration::from_secs(self.reads_for.get())).await;
        match self.unread.get() {
            true => Err(()),
            // Whoever waits has its turn once this worker gives the lease back.
            false => Ok((self.waiting.get() && self.held.get()).then_some(1)),
        }
    }
}

struct Host<'a> {
    admission: Admission<'a, Plane>,
    plane: &'a Plane,
    running: Cell<usize>,
    /// Each pass with the seconds at which it began and ended.
    ran: RefCell<Vec<(&'static str, u64, u64)>>,
    most: Cell<usize>,
}

impl<'a> Host<'a> {
    fn new(plane: &'a Plane, stop: &watch::Sender<bool>) -> Self {
        Self {
            admission: Admission::new(plane, "worker-1".into(), "runner", stop.subscribe()),
            plane,
            running: Cell::default(),
            ran: RefCell::default(),
            most: Cell::default(),
        }
    }

    /// A pass that is asked for at one second and takes so many. None: it has no share.
    async fn pass(
        &self,
        name: &'static str,
        share: Option<(&'static str, usize)>,
        at: u64,
        takes: u64,
    ) -> Admitted<()> {
        sleep(Duration::from_secs(at)).await;
        let share = share.map(|(context, sessions)| Share {
            holds: vec![context],
            sessions,
        });
        let places = self.admission.places();
        // A job asks for itself.
        if !name.starts_with("job:") {
            places.asks(name, share.as_ref());
        }
        let work = async {
            let began = self.plane.at();
            self.running.set(self.running.get() + 1);
            self.most.set(self.most.get().max(self.running.get()));
            sleep(Duration::from_secs(takes)).await;
            self.running.set(self.running.get() - 1);
            self.ran.borrow_mut().push((name, began, self.plane.at()));
        };
        let admitted = self.admission.pass(name, work).await;
        places.over(name, false);
        admitted
    }

    fn began(&self, name: &str) -> u64 {
        let ran = self.ran.borrow();
        ran.iter().find(|(ran, ..)| *ran == name).expect(name).1
    }
}

#[tokio::test(start_paused = true)]
async fn two_with_databases_of_their_own_pass_under_one_lease() {
    let (plane, stop) = (Plane::new(), watch::Sender::new(false));
    let host = Host::new(&plane, &stop);
    tokio::join!(
        host.pass("a", Some(("x", 3)), 0, 20),
        host.pass("b", Some(("y", 3)), 1, 4),
        host.pass("c", Some(("z", 3)), 2, 30),
    );
    // The third waits for the second to end, and outlasts the one that took the lease.
    assert_eq!(
        *host.ran.borrow(),
        [("b", 1, 5), ("a", 0, 20), ("c", 5, 35)]
    );
    assert_eq!(host.most.get(), 2);
    assert_eq!(*plane.log.borrow(), [("taken", 0), ("back", 35)]);
}

#[tokio::test(start_paused = true)]
async fn whoever_may_not_run_beside_another_waits_and_nobody_passes_it() {
    for (name, share) in [
        ("the same database", Some(("x", 3))),
        ("too many sessions", Some(("y", 6))),
        ("a pass that needs the host to itself", None),
    ] {
        let (plane, stop) = (Plane::new(), watch::Sender::new(false));
        let host = Host::new(&plane, &stop);
        tokio::join!(
            host.pass("a", Some(("x", 3)), 0, 20),
            host.pass("b", share, 1, 4),
            host.pass("c", Some(("z", 3)), 2, 4),
        );
        assert_eq!(host.began("b"), 20, "{name}");
        assert!(host.began("c") >= 20, "{name}");
        if share.is_none() {
            assert_eq!(host.most.get(), 1);
        }
        assert!(!plane.held.get());
    }
}

#[tokio::test(start_paused = true)]
async fn jobs_that_wait_take_turns_with_the_groups_while_two_groups_pass_together() {
    let (plane, stop) = (Plane::new(), watch::Sender::new(false));
    let host = Host::new(&plane, &stop);
    tokio::join!(
        host.pass("a", Some(("x", 3)), 0, 10),
        host.pass("job:0", None, 1, 4),
        host.pass("job:1", None, 1, 4),
        host.pass("b", Some(("x", 3)), 2, 4),
        host.pass("c", Some(("y", 3)), 2, 5),
        host.pass("d", Some(("z", 3)), 2, 4),
    );
    let order = ["job:0", "b", "job:1", "c", "d"].map(|name| host.began(name));
    // The second job could not run beside b, so c does.
    assert_eq!(order, [10, 14, 19, 14, 23]);
}

#[tokio::test(start_paused = true)]
async fn a_job_waits_for_one_that_came_in_beside_the_first_and_for_no_more() {
    let (plane, stop) = (Plane::new(), watch::Sender::new(false));
    let host = Host::new(&plane, &stop);
    tokio::join!(
        host.pass("a", Some(("w", 3)), 0, 10),
        host.pass("job:0", None, 1, 4),
        host.pass("b", Some(("x", 3)), 2, 4),
        host.pass("c", Some(("y", 3)), 3, 6),
        host.pass("d", Some(("z", 3)), 4, 4),
    );
    // The first has ended at 10, so d stays behind the job though it would fit beside c.
    let order = ["b", "c", "job:0", "d"].map(|name| host.began(name));
    assert_eq!(order, [2, 6, 12, 16]);
    assert_eq!(host.most.get(), 2);
}

#[tokio::test(start_paused = true)]
async fn one_begins_beside_another_only_while_the_lease_outlasts_it() {
    for (renewal, asks, began) in [
        // Held until 90, so a pass of up to 75 s has the time until 15.
        (Renewal::Stalled, 14, 14),
        (Renewal::Stalled, 16, 60),
        (Renewal::Kept, 50, 50),
        (Renewal::Lost, 5, 5),
        (Renewal::Lost, 11, 60),
    ] {
        let (plane, stop) = (Plane::new(), watch::Sender::new(false));
        plane.renewal.set(renewal);
        let host = Host::new(&plane, &stop);
        // Longer than any wait for the turn, so that it is asked for again as the schedule does.
        let second = async {
            sleep(Duration::from_secs(asks)).await;
            while host.pass("b", Some(("y", 3)), 0, 1).await != Admitted::Ran(()) {}
        };
        tokio::join!(host.pass("a", Some(("x", 3)), 0, 60), second);
        assert_eq!(host.began("b"), began, "asked at {asks}");
        let taken = plane.log.borrow().iter().filter(|l| l.0 == "taken").count();
        assert_eq!(taken, 1 + usize::from(began == 60), "asked at {asks}");
        assert!(!plane.held.get());
    }
}

#[tokio::test(start_paused = true)]
async fn none_begins_beside_another_once_the_lease_is_lost_while_it_asks() {
    for (renewal, began) in [(Renewal::Kept, 11), (Renewal::Lost, 60)] {
        let (plane, stop) = (Plane::new(), watch::Sender::new(false));
        plane.renewal.set(renewal);
        let host = Host::new(&plane, &stop);
        // Asks from 9 to 11, while the first pass's renewal at 10 has its answer.
        let second = async {
            sleep(Duration::from_secs(9)).await;
            plane.reads_for.set(2);
            let asked =
                async { while host.pass("b", Some(("y", 3)), 0, 1).await != Admitted::Ran(()) {} };
            let quick = async {
                sleep(Duration::from_secs(3)).await;
                plane.reads_for.set(0);
            };
            tokio::join!(asked, quick);
        };
        tokio::join!(host.pass("a", Some(("x", 3)), 0, 60), second);
        assert_eq!(host.began("b"), began);
    }
}

#[tokio::test(start_paused = true)]
async fn none_begins_beside_another_while_a_worker_waits_or_the_lease_is_unread() {
    for unread in [false, true] {
        let (plane, stop) = (Plane::new(), watch::Sender::new(false));
        let host = Host::new(&plane, &stop);
        let changes = async {
            sleep(Duration::from_secs(1)).await;
            match unread {
                true => plane.unread.set(true),
                false => plane.waiting.set(true),
            }
        };
        tokio::join!(
            host.pass("a", Some(("x", 3)), 0, 20),
            host.pass("b", Some(("y", 3)), 2, 4),
            host.pass("c", Some(("z", 3)), 3, 4),
            changes,
        );
        assert_eq!(host.began("b"), 20);
        // The other worker had its chance in between.
        assert_eq!(plane.log.borrow()[..2], [("taken", 0), ("back", 20)]);
    }
}

/// Those that are due before it may need its databases, and then ask only after its turn.
#[tokio::test(start_paused = true)]
async fn one_that_may_not_come_in_beside_another_begins_as_soon_as_that_has_ended() {
    let (plane, stop) = (Plane::new(), watch::Sender::new(false));
    let host = Host::new(&plane, &stop);
    let places = host.admission.places();
    places.due("a");
    places.due("c");
    places.due("b");
    plane.waiting.set(true);
    tokio::join!(
        host.pass("a", Some(("x", 3)), 0, 20),
        host.pass("b", Some(("y", 3)), 1, 4),
    );
    assert_eq!(host.began("b"), 20);
}

/// Two that take turns beside each other could keep the lease for good.
#[tokio::test(start_paused = true)]
async fn the_lease_is_given_back_though_there_is_always_one_more_to_run() {
    let (plane, stop) = (Plane::new(), watch::Sender::new(false));
    let host = Host::new(&plane, &stop);
    let busy = async |name: &'static str, context: &'static str, takes: u64| -> () {
        loop {
            host.pass(name, Some((context, 3)), 0, takes).await;
        }
    };
    tokio::select! {
        () = busy("a", "x", 3) => unreachable!(),
        () = busy("b", "y", 4) => unreachable!(),
        () = busy("c", "z", 5) => unreachable!(),
        () = sleep(Duration::from_secs(300)) => {}
    }
    let log = plane.log.borrow();
    assert!(log.len() > 20, "{log:?}");
    for held in log.as_chunks::<2>().0 {
        let [("taken", from), ("back", to)] = held else {
            panic!("{log:?}");
        };
        // The chain's limit and one more pass of each.
        assert!(to - from <= 20, "{log:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_host_that_stops_ends_both_and_begins_none() {
    let (plane, stop) = (Plane::new(), watch::Sender::new(false));
    let host = Host::new(&plane, &stop);
    let (a, b, c, ()) = tokio::join!(
        host.pass("a", Some(("x", 3)), 0, 20),
        host.pass("b", Some(("y", 3)), 1, 30),
        host.pass("c", Some(("z", 3)), 2, 4),
        async {
            sleep(Duration::from_secs(5)).await;
            stop.send_replace(true);
        }
    );
    assert_eq!(
        (a, b, c),
        (Admitted::Ran(()), Admitted::Ran(()), Admitted::Stopped)
    );
    assert_eq!(*plane.log.borrow(), [("taken", 0), ("back", 31)]);
}
