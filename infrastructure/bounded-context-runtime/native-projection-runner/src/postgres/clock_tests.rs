use super::*;

const LENGTH: Duration = Duration::from_secs(40);
const CONFIGURED: Duration = Duration::from_secs(30);

/// A clock whose call, and whose running pass, began `ago`.
fn at(ago: Duration) -> Clock {
    let mut clock = Clock::new(LENGTH);
    clock.started -= ago;
    clock.end -= ago;
    clock.began.set(clock.started);
    clock
}

fn seconds(seconds: u64) -> Duration {
    Duration::from_secs(seconds)
}

fn near(timeout: Option<Duration>, expected: u64) -> bool {
    timeout.is_some_and(|timeout| timeout.abs_diff(seconds(expected)) < seconds(1))
}

#[test]
fn a_page_starts_events_for_a_quarter_and_single_events_for_three() {
    for (ago, shared, alone) in [(0, true, true), (9, true, true), (11, false, true)] {
        assert_eq!(at(seconds(ago)).may_start(true), shared, "{ago}");
        assert_eq!(at(seconds(ago)).may_start(false), alone, "{ago}");
    }
    assert!(at(seconds(29)).may_start(false));
    assert!(!at(seconds(31)).may_start(false));
}

#[test]
fn a_later_pass_of_one_call_shares_out_what_is_left() {
    let clock = at(seconds(20));
    assert!(!clock.may_start(true));
    clock.begin_pass();
    assert!(clock.may_start(true));
    // Half of the twenty seconds left.
    assert!(near(clock.limit.get().map(|l| l - Instant::now()), 10));
}

#[test]
fn a_pages_first_event_has_until_the_end_and_a_later_one_until_half() {
    let clock = at(seconds(9));
    assert_eq!(clock.applying(), Ok(()));
    assert_eq!(clock.left().as_secs(), 30);
    assert!(clock.may_start(true));
    assert_eq!(clock.left().as_secs(), 10);
    // The page rolled back: each of its events has the rest on its own.
    clock.closed();
    assert_eq!(clock.applying(), Ok(()));
    assert!(clock.may_start(false));
    assert_eq!(clock.left().as_secs(), 30);
}

#[test]
fn a_refused_event_leaves_the_time_of_what_is_done_as_it_was() {
    let clock = at(seconds(12));
    assert_eq!(clock.applying(), Ok(()));
    assert!(!clock.may_start(true));
    assert_eq!(clock.left().as_secs(), 27);
}

#[test]
fn an_ordinary_transaction_sets_no_timeout_of_its_own() {
    let clock = Clock::new(LENGTH);
    assert_eq!(clock.applying(), Ok(()));
    assert_eq!(clock.opening(CONFIGURED), None);
    assert_eq!(clock.shorten(), None);
    clock.closed();
    assert_eq!(clock.shorten(), None);
}

#[test]
fn a_statement_gets_no_more_than_the_time_left_and_the_end_two_seconds() {
    let clock = at(seconds(25));
    assert_eq!(clock.applying(), Ok(()));
    assert!(near(clock.opening(CONFIGURED), 15));
    // Set once, not ahead of every statement.
    assert_eq!(clock.shorten(), None);
    // A handler's own statement set a shorter one, which stays.
    clock.bounded(seconds(5));
    assert_eq!(clock.shorten(), None);

    let clock = at(seconds(41));
    clock.bounded(CONFIGURED);
    assert_eq!(clock.applying(), Err(Error::Overrun));
    assert_eq!(clock.shorten(), Some(Duration::ZERO));
    assert_eq!(statement(Duration::ZERO), "SET LOCAL statement_timeout=1");
    clock.closed();
    assert_eq!(clock.shorten(), Some(CLOSING));
}

#[test]
fn a_failure_as_the_time_ends_is_the_times_unless_it_has_a_cause_of_its_own() {
    let late = at(LENGTH);
    assert_eq!(late.applying(), Err(Error::Overrun));
    assert_eq!(late.check(), Err(Error::Overrun));
    for error in [
        Error::Database,
        Error::Source,
        Error::Recovery,
        Error::Generation,
    ] {
        assert_eq!(late.fault(error), Error::Overrun);
    }
    for error in [Error::Handler, Error::Identity, Error::Lease, Error::Drain] {
        assert_eq!(late.fault(error), error);
    }
    // A page's error is told apart only after its rollback.
    late.closed();
    assert_eq!(late.fault(Error::Database), Error::Overrun);
    assert_eq!(late.fault(Error::Handler), Error::Handler);

    let early = at(seconds(1));
    assert_eq!(early.applying(), Ok(()));
    assert_eq!(early.check(), Ok(()));
    assert_eq!(early.fault(Error::Database), Error::Database);
}

#[test]
fn work_no_statement_ends_starts_only_with_the_time_it_may_take() {
    assert_eq!(Clock::new(LENGTH).time_for(seconds(24)), Ok(()));
    let clock = at(seconds(17));
    assert_eq!(clock.applying(), Ok(()));
    assert_eq!(clock.time_for(seconds(22)), Ok(()));
    assert_eq!(clock.time_for(seconds(24)), Err(Error::Overrun));
}

#[tokio::test]
async fn a_read_outside_any_transaction_ends_with_the_time() {
    let clock = Clock::new(Duration::ZERO);
    assert_eq!(clock.read(async { 7 }).await, Ok(7));
    let began = Instant::now();
    let never = std::future::pending::<()>();
    assert_eq!(clock.read(never).await, Err(Error::Overrun));
    assert!(began.elapsed() >= CLOSING);
}
