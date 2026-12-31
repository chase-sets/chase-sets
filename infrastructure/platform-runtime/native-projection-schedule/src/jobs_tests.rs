//! Many of the worker's jobs wait for the host's turn at once: they hold nothing meanwhile,
//! and no group waits for more than one of them.
use super::tests::{Fake, order, stoppable};
use super::*;

const JOBS: [&str; 10] = [
    "job:0", "job:1", "job:2", "job:3", "job:4", "job:5", "job:6", "job:7", "job:8", "job:9",
];

#[tokio::test(start_paused = true)]
async fn after_a_job_a_group_that_waits_goes_before_the_other_jobs() {
    let mut asks: Vec<_> = JOBS.iter().map(|job| (*job, 0, 1)).collect();
    // Both ask while the first job runs, and the first one again while the third job does.
    asks.extend([("cart", 0, 1), ("search", 0, 1), ("cart", 4, 1)]);
    assert_eq!(
        order(&asks).await,
        [
            "job:0", "cart", "job:1", "search", "job:2", // From second 4.
            "cart", "job:3", "job:4", "job:5", "job:6", "job:7", "job:8", "job:9",
        ]
    );
}

#[tokio::test(start_paused = true)]
async fn a_group_that_a_worker_asks_for_is_no_job() {
    // Among groups, and between a group and the job behind it, arrival decides as ever.
    let ran = order(&[("cart", 0, 2), ("job:0", 1, 1), ("search", 1, 1)]).await;
    assert_eq!(ran, ["cart", "job:0", "search"]);
}

#[tokio::test(start_paused = true)]
async fn after_a_job_the_next_one_waits_two_seconds_for_a_group_that_fell_due() {
    let leases = Fake::default();
    let stop = watch::Sender::new(false);
    let admission = &stoppable(&leases, &stop);
    let places = admission.places();
    let began = Instant::now();
    let job = async |name: &str| {
        let work = async {
            let at = began.elapsed().as_millis();
            sleep(Duration::from_secs(1)).await;
            at
        };
        match admission.pass(name, work).await {
            Admitted::Ran(at) => at,
            other => panic!("{other:?}"),
        }
    };
    let falls_due = async {
        sleep(Duration::from_millis(500)).await;
        // After both jobs asked, and it needs no pass in the end.
        places.due("cart");
    };
    let ran = tokio::join!(job("job:0"), job("job:1"), job("job:2"), falls_due);
    assert_eq!((ran.0, ran.1), (0, 3_000));
    // It still has not asked, and holds nobody up for longer than that.
    assert_eq!(ran.2, 6_000);
}

#[tokio::test(start_paused = true)]
async fn jobs_that_wait_hold_no_lease_and_all_end_when_the_host_stops() {
    let leases = Fake::default();
    let stop = watch::Sender::new(false);
    let admission = &stoppable(&leases, &stop);
    let began = Instant::now();
    let running = admission.pass("cart", sleep(Duration::from_secs(20)));
    let waits = |name: &'static str| async move {
        sleep(Duration::from_secs(1)).await;
        let ran = admission.pass(name, async { panic!("{name} began") }).await;
        (ran, began.elapsed())
    };
    let [a, b, c, d, e, f, g, h, i, j] = JOBS.map(waits);
    let all = async { tokio::join!(a, b, c, d, e, f, g, h, i, j) };
    let stops = async {
        sleep(Duration::from_secs(12)).await;
        let taken = |line: &&String| line.starts_with("acquire");
        assert_eq!(leases.log.borrow().iter().filter(taken).count(), 1);
        stop.send_replace(true);
    };
    let (ran, waited, ()) = tokio::join!(running, all, stops);
    assert_eq!(ran, Admitted::Ran(()));
    let ended = (Admitted::Stopped, Duration::from_secs(12));
    let (a, b, c, d, e, f, g, h, i, j) = waited;
    assert!(
        [a, b, c, d, e, f, g, h, i, j]
            .iter()
            .all(|one| *one == ended)
    );
    assert!(!leases.held.get());
}
