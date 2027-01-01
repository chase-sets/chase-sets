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

/// What was looked after, and when, in `seconds`.
async fn kept(fake: &Fake, seconds: u64, compacts: bool) -> Vec<(&'static str, u64)> {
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
    let compact = async || {
        keep("ledger");
        match compacts {
            true => Ok(()),
            false => Err(Cause::Connect.into()),
        }
    };
    let forget = async || {
        keep("generations");
        Ok(())
    };
    let stops = async {
        sleep(Duration::from_secs(seconds)).await;
        stop.send_replace(true);
    };
    tokio::join!(upkeep(&leased, stop.subscribe(), compact, forget), stops);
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
    let mut looked = kept(&fake, 700, true).await;
    // At one time in either order.
    looked.sort_by_key(|(what, at)| (*at, *what != "ledger"));
    assert_eq!(looked, twice);
    assert!(fake.held.borrow().is_empty());
    let elsewhere = ["job:projection-ledger-compaction".to_owned()];
    fake.elsewhere.replace(elsewhere.into());
    assert_eq!(kept(&fake, 10, true).await, [("generations", 0)]);
}

#[tokio::test(start_paused = true)]
async fn what_failed_is_tried_again_sooner() {
    let fake = Fake::default();
    let kept = kept(&fake, 20, false).await;
    let ledger: Vec<_> = kept.iter().filter(|(what, _)| *what == "ledger").collect();
    assert_eq!(ledger, [&("ledger", 0), &("ledger", 5), &("ledger", 15)]);
    let words = "The tables could not be kept: connect.";
    let lines = fake.lines.borrow();
    assert!(
        lines
            .iter()
            .any(|(_, _, error)| error.as_deref() == Some(words))
    );
}
