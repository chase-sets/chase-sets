use super::*;
use chase_sets_projection_schedule::admission::Admission;
use std::{cell::RefCell, rc::Rc};

/// Answers as told, or that it is unreachable, and counts how often it was asked.
#[derive(Clone, Default)]
pub(crate) struct Fake(pub(crate) Rc<(Cell<bool>, Cell<u32>)>);

impl Fake {
    pub(crate) fn answering(answers: bool) -> Self {
        let fake = Self::default();
        fake.0.0.set(answers);
        fake
    }

    pub(crate) fn asked(&self) -> u32 {
        self.0.1.get()
    }
}

impl Database for Fake {
    async fn answers(&self) -> Result<(), Cause> {
        self.0.1.set(self.asked() + 1);
        self.0.0.get().then_some(()).ok_or(Cause::Connect)
    }
}

/// One that never answers.
struct Silent;

impl Database for Silent {
    async fn answers(&self) -> Result<(), Cause> {
        std::future::pending().await
    }
}

impl Database for &Cell<Result<(), Cause>> {
    async fn answers(&self) -> Result<(), Cause> {
        self.get()
    }
}

/// The admission's leases: free, or held by another worker.
#[derive(Default)]
pub(crate) struct Turns {
    pub(crate) elsewhere: Cell<bool>,
    pub(crate) taken: RefCell<Vec<String>>,
    pub(crate) unread: Cell<bool>,
    pub(crate) given_back: Cell<u32>,
    /// How long it takes to say who has the admission.
    pub(crate) takes: Cell<Duration>,
}

impl Leases for Turns {
    type Held = ();
    type Error = ();

    async fn acquire(&self, name: &str, _: &str, _: u64) -> Result<Option<()>, ()> {
        self.taken.borrow_mut().push(name.into());
        if !self.takes.get().is_zero() {
            tokio::time::sleep(self.takes.get()).await;
        }
        if self.unread.get() {
            return Err(());
        }
        Ok((!self.elsewhere.get()).then_some(()))
    }

    async fn renew(&self, (): &(), _: u64) -> Result<bool, ()> {
        Ok(true)
    }

    async fn release(&self, (): ()) -> Result<(), ()> {
        self.given_back.set(self.given_back.get() + 1);
        Ok(())
    }

    async fn held_by_other(&self, _: [&str; 2], _: &str) -> Result<Option<i64>, ()> {
        Ok(None)
    }
}

impl Turns {
    pub(crate) fn admission(&self, stop: &watch::Sender<bool>) -> Admission<'_, Self> {
        Admission::new(self, "worker".into(), "runner", stop.subscribe())
    }
}

/// A host that does not stop.
fn running() -> watch::Sender<bool> {
    watch::Sender::new(false)
}

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(16)
}

#[tokio::test(start_paused = true)]
async fn one_database_that_refuses_holds_back_only_who_uses_it() {
    let (catalog, orders) = (Fake::answering(true), Fake::answering(false));
    let reach = Reach::new([("catalog", catalog.clone()), ("ordering", orders.clone())]);
    // Nothing runs on a database that has not been checked.
    assert!(reach.refuses(&["catalog"]) && reach.refuses(&["ordering"]));
    let told = reach.refused();
    reach.check_all(soon()).await;
    assert_eq!(*told.borrow(), [("ordering", Cause::Connect)]);
    assert!(!reach.refuses(&["catalog"]));
    assert!(reach.refuses(&["catalog", "ordering"]));
    assert_eq!((catalog.asked(), orders.asked()), (1, 1));
}

/// An outage and a wrong binding are told apart, also when one turns into the other.
#[tokio::test(start_paused = true)]
async fn it_is_told_why_a_database_refuses() {
    let answers = Cell::new(Err(Cause::Connect));
    let reach = Reach::new([("ordering", &answers)]);
    let mut told = reach.refused();
    reach.check_all(soon()).await;
    assert_eq!(*told.borrow_and_update(), [("ordering", Cause::Connect)]);
    answers.set(Err(Cause::Refused));
    reach.check_all(soon()).await;
    assert!(told.has_changed().unwrap());
    assert_eq!(*told.borrow_and_update(), [("ordering", Cause::Refused)]);
}

#[tokio::test(start_paused = true)]
async fn one_that_never_answers_costs_its_own_time_and_no_more_than_the_limit() {
    let reach = Reach::new([("a", Silent), ("b", Silent), ("c", Silent), ("d", Silent)]);
    let began = Instant::now();
    reach.check_all(soon()).await;
    assert_eq!(began.elapsed(), Duration::from_secs(16));
    assert!(reach.refuses(&["d"]));
}

#[tokio::test(start_paused = true)]
async fn a_failed_pass_finds_which_of_its_databases_refuses() {
    let (catalog, orders) = (Fake::answering(true), Fake::answering(true));
    let reach = Reach::new([("catalog", catalog.clone()), ("ordering", orders.clone())]);
    reach.check_all(soon()).await;
    // Its databases answer, so the pass failed for another reason.
    assert!(!reach.check(&["catalog"], soon()).await);
    assert_eq!((catalog.asked(), orders.asked()), (2, 1));
    orders.0.0.set(false);
    assert!(reach.check(&["catalog", "ordering"], soon()).await);
    assert!(!reach.refuses(&["catalog"]));
}

#[tokio::test(start_paused = true)]
async fn one_that_refuses_is_asked_ever_less_often_and_found_answering_again() {
    let orders = Fake::answering(false);
    let reach = Reach::new([("ordering", orders.clone())]);
    reach.check_all(soon()).await;
    let turns = Turns::default();
    let admission = turns.admission(&running());
    let mut told = reach.refused();
    told.mark_unchanged();
    let mut rechecking = std::pin::pin!(reach.recheck(&admission, std::future::pending()));
    let mut seconds = Vec::new();
    for second in 1..=200 {
        let before = orders.asked();
        tokio::select! {
            biased;
            () = &mut rechecking => unreachable!(),
            () = tokio::time::sleep(Duration::from_secs(1)) => {}
        }
        if orders.asked() > before {
            seconds.push(second);
        }
    }
    // After 1, 2, 4, 8, 16 and 32 s, then every minute.
    assert_eq!(seconds.len(), 8, "{seconds:?}");
    assert!(!told.has_changed().unwrap());
    // Each in a turn of the admission.
    assert_eq!(turns.taken.borrow().len(), 8);
    orders.0.0.set(true);
    tokio::select! {
        biased;
        () = &mut rechecking => unreachable!(),
        () = tokio::time::sleep(LONGEST_WAIT) => {}
    }
    assert!(told.has_changed().unwrap());
    assert!(told.borrow().is_empty() && !reach.refuses(&["ordering"]));
}

#[tokio::test(start_paused = true)]
async fn a_turn_another_worker_has_says_nothing_about_the_database() {
    let orders = Fake::answering(true);
    let reach = Reach::new([("ordering", orders.clone())]);
    let turns = Turns::default();
    turns.elsewhere.set(true);
    let admission = turns.admission(&running());
    let mut rechecking = std::pin::pin!(reach.recheck(&admission, std::future::pending()));
    let wait = async |seconds| tokio::time::sleep(Duration::from_secs(seconds)).await;
    tokio::select! { biased; () = &mut rechecking => unreachable!(), () = wait(10) => {} }
    assert_eq!(orders.asked(), 0);
    assert!(turns.taken.borrow().len() >= 9);
    turns.elsewhere.set(false);
    tokio::select! { biased; () = &mut rechecking => unreachable!(), () = wait(2) => {} }
    assert!(!reach.refuses(&["ordering"]));
}

/// A pass checks its databases itself, and its answer is the newer one.
#[tokio::test(start_paused = true)]
async fn a_check_that_waited_in_vain_leaves_what_was_found_meanwhile() {
    let orders = Fake::answering(true);
    let reach = Reach::new([("ordering", orders.clone())]);
    let turns = Turns::default();
    turns.elsewhere.set(true);
    turns.takes.set(Duration::from_secs(1));
    let admission = turns.admission(&running());
    let mut rechecking = std::pin::pin!(reach.recheck(&admission, std::future::pending()));
    // While the admission is asked for.
    let found = async {
        while turns.taken.borrow().is_empty() {
            tokio::task::yield_now().await;
        }
        assert!(!reach.check(&["ordering"], soon()).await);
        tokio::time::sleep(Duration::from_secs(30)).await;
    };
    tokio::select! { biased; () = &mut rechecking => unreachable!(), () = found => {} }
    assert!(!reach.refuses(&["ordering"]));
}

#[tokio::test(start_paused = true)]
async fn a_host_that_stops_ends_the_check_under_way_first() {
    let reach = Reach::new([("ordering", Silent)]);
    let turns = Turns::default();
    let admission = turns.admission(&running());
    let began = Instant::now();
    reach
        .recheck(&admission, tokio::time::sleep(Duration::from_secs(1)))
        .await;
    assert_eq!(began.elapsed(), CHECK_LIMIT);
    assert_eq!(turns.given_back.get(), 1);
}
