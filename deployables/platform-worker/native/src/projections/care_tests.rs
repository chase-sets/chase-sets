use super::*;
use crate::{leased::Pace, operator_runs::tests::Fake};
use std::cell::RefCell;
use tokio::time::{Instant as Now, sleep};

#[test]
fn the_waits_are_the_typescript_workers_and_go_on_rising() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let incumbent = words(include_str!(
        "../../../../../bounded-contexts/payments/features/payments/read-model/waiting-refunds.ts"
    ));
    assert!(incumbent.contains(&words(WAITING)));
    let minute = Duration::from_secs(60);
    let waits = Waits {
        reserved: 0.0,
        asked: 90.0,
        read: Instant::now().checked_sub(minute).expect("a minute ago"),
    };
    let [reserved, asked, unread] = waits.now();
    assert_eq!(reserved, ("reserved", 0.0));
    assert!(asked.0 == "asked" && (150.0..155.0).contains(&asked.1));
    assert!(unread.0 == "unread" && (60.0..65.0).contains(&unread.1));
}

#[tokio::test(start_paused = true)]
async fn the_jobs_lateness_is_read_each_minute_and_told_of_from_ten_minutes_on() {
    let worker = include_str!("../../../src/main.ts");
    assert!(worker.contains("const LATE_JOB_SECONDS = 600;"));
    assert!(worker.contains("type: \"platform-worker.jobs.late\","));
    let rules = include_str!(
        "../../../../../infrastructure/observability/stack/grafana/provisioning/alerting/platform-api-alerts.yml"
    );
    let rule = rules
        .split("uid: worker-job-late")
        .nth(1)
        .expect("the rule");
    let rule = rule.split("- uid:").next().expect("the rule's own text");
    assert!(rule.contains("params: [600]") && rule.contains("chase_sets_worker_job_late_seconds"));

    let (began, reads, told) = (Now::now(), RefCell::new(0), RefCell::new(Vec::new()));
    let stop = watch::Sender::new(false);
    let read = async || {
        let job = |name: &str, seconds: f64| (name.to_owned(), seconds);
        *reads.borrow_mut() += 1;
        match *reads.borrow() {
            1 => Ok(Vec::new()),
            2 => Ok(vec![job("first", 600.0)]),
            3 => Ok(vec![
                job("first", 660.0),
                job("second", 601.0),
                job("third", 40.0),
            ]),
            _ => Err(Cause::Connect.into()),
        }
    };
    let heard = |late: Result<&[(String, f64)], Cause>| {
        let late = late.map(|late| late.iter().map(|(job, _)| job.clone()).collect::<Vec<_>>());
        let late = late.map_err(Cause::word);
        told.borrow_mut().push((began.elapsed().as_secs(), late));
    };
    let stops = async {
        sleep(Duration::from_secs(200)).await;
        stop.send_replace(true);
    };
    tokio::join!(lateness(read, "test", stop.subscribe(), heard), stops);
    assert_eq!(*reads.borrow(), 4);
    let late = Ok(vec!["first".to_owned(), "second".to_owned()]);
    assert_eq!(
        *told.borrow(),
        [(120, late), (180, Err(Cause::Connect.word()))]
    );
}

#[test]
fn the_tables_are_looked_after_as_often_as_in_the_typescript_worker() {
    let worker = include_str!("../../../../../infrastructure/platform-runtime/worker.ts");
    assert!(worker.contains("const PROJECTION_CLEANUP_INTERVAL_MS = 600_000;"));
    assert!(worker.contains("dueAt = Date.now() + PROJECTION_CLEANUP_INTERVAL_MS;"));
    assert_eq!(EVERY, Duration::from_millis(600_000));
}

/// What was looked after, and when, in `seconds`. The first context can fail, and the second one has
/// `batches` to delete, each of which takes four seconds.
async fn kept(
    fake: &Fake,
    seconds: u64,
    (compacts, batches): (bool, usize),
) -> Vec<(&'static str, u64)> {
    let leased = Leased {
        board: fake,
        owner: "worker-1",
        pace: Pace {
            poll: Duration::from_secs(1),
            ttl_ms: 30_000,
            renew_ms: 10_000,
        },
    };
    let (stop, began, kept) = (watch::Sender::new(false), Now::now(), RefCell::default());
    let keep = |what: &'static str| {
        let kept: &RefCell<Vec<_>> = &kept;
        kept.borrow_mut().push((what, began.elapsed().as_secs()));
    };
    let tables = [("catalog", "first"), ("payments", "second")];
    let compact = async |of: &&'static str, goes_on: &dyn Fn() -> bool| match *of {
        "first" if compacts => Ok(()),
        "first" => Err(Cause::Connect.into()),
        _ => {
            keep("ledger");
            for _ in 0..batches {
                if !goes_on() {
                    keep("ended");
                    break;
                }
                sleep(Duration::from_secs(4)).await;
            }
            Ok(())
        }
    };
    let forget = async |of: &&'static str| {
        if *of == "second" {
            keep("generations");
        }
        Ok(())
    };
    let stops = async {
        sleep(Duration::from_secs(seconds)).await;
        stop.send_replace(true);
    };
    let upkeep = upkeep(&leased, stop.subscribe(), &tables, compact, forget);
    tokio::join!(upkeep, stops);
    kept.into_inner()
}

#[tokio::test(start_paused = true)]
async fn the_tables_are_looked_after_every_ten_minutes_by_one_worker() {
    let fake = Fake::default();
    let twice = [
        ("ledger", 0),
        ("generations", 0),
        ("ledger", 600),
        ("generations", 600),
    ];
    let mut looked = kept(&fake, 700, (true, 0)).await;
    // At one time in either order.
    looked.sort_by_key(|(what, at)| (*at, *what != "ledger"));
    assert_eq!(looked, twice);
    assert!(fake.held.borrow().is_empty());
    let elsewhere = ["job:projection-ledger-compaction".to_owned()];
    fake.elsewhere.replace(elsewhere.into());
    assert_eq!(kept(&fake, 10, (true, 0)).await, [("generations", 0)]);
}

#[tokio::test(start_paused = true)]
async fn a_long_round_ends_with_the_worker_or_its_lease() {
    let ledger = |kept: Vec<(&'static str, u64)>| -> Vec<(&'static str, u64)> {
        let of_ledger = kept.into_iter().filter(|(what, _)| *what != "generations");
        of_ledger.collect()
    };
    let fake = Fake::default();
    let stopped = kept(&fake, 11, (true, 1_000)).await;
    assert_eq!(ledger(stopped), [("ledger", 0), ("ended", 12)]);
    assert!(fake.held.borrow().is_empty());
    // The first renewal is refused, ten seconds in.
    fake.loses.set(true);
    let lost = ledger(kept(&fake, 14, (true, 1_000)).await);
    assert_eq!(lost[..2], [("ledger", 0), ("ended", 12)]);
}

#[tokio::test(start_paused = true)]
async fn what_failed_is_tried_again_sooner() {
    let fake = Fake::default();
    let kept = kept(&fake, 20, (false, 0)).await;
    let ledger: Vec<_> = kept.iter().filter(|(what, _)| *what == "ledger").collect();
    assert_eq!(ledger, [&("ledger", 0), &("ledger", 5), &("ledger", 15)]);
    // The other context is looked after all the same.
    let words = "The tables of these contexts could not be kept: catalog (connect).";
    let lines = fake.lines.borrow();
    assert!(
        lines
            .iter()
            .any(|(_, _, error)| error.as_deref() == Some(words))
    );
}
