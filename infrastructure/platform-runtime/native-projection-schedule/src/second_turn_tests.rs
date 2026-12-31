//! The turns that the schedule gives beside another.
use super::*;

/// Each group has databases of its own and few sessions.
fn apart() -> [Option<Share>; 3] {
    ["x", "y", "z"].map(|context| {
        Some(Share {
            holds: vec![context],
            sessions: 3,
        })
    })
}

/// Group a's next pass takes so long, and the others' 100 ms.
fn busy(seconds: u64) -> World {
    let world = World::new();
    world.shares.replace(apart());
    world.took.set(Duration::from_millis(100));
    world.slow.set(Some((0, Duration::from_secs(seconds))));
    world
}

/// Lets every group have its first pass, then has group a begin its long one.
async fn begin(world: &World) {
    seconds(30).await;
    begin_long(world).await;
}

async fn begin_long(world: &World) {
    world.noted();
    world.append("one");
    while world.count("run a") == 0 {
        sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(start_paused = true)]
async fn small_groups_have_their_turns_beside_a_long_one_and_one_at_a_time() {
    let world = busy(20);
    during(&world, async |_| {
        begin(&world).await;
        world.append("two");
        seconds(3).await;
        let log = world.noted();
        let runs: Vec<_> = log.iter().filter(|l| l.starts_with("run")).collect();
        assert_eq!(runs, ["run a", "run b beside a", "run c beside a"]);
        for line in ["publish b 1 \"caught-up\"", "ready b 6", "ready c 6"] {
            assert!(log.iter().any(|l| l == line), "{log:?}");
        }
        seconds(20).await;
        assert_eq!(world.count("publish a 1 \"caught-up\""), 1);
        assert!(!world.log.borrow().iter().any(|l| l.starts_with("run")));
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_group_with_much_to_do_or_that_needs_more_than_its_databases_has_the_first_turn() {
    type Change = fn(&World);
    let changes: [(&str, Change); 9] = [
        ("the same database", |w| {
            w.shares.borrow_mut()[1].as_mut().unwrap().holds.push("x")
        }),
        ("many sessions", |w| {
            w.shares.borrow_mut()[1].as_mut().unwrap().sessions = 6
        }),
        ("no share", |w| w.shares.borrow_mut()[1] = None),
        ("the first has none", |w| w.shares.borrow_mut()[0] = None),
        ("a page behind", |w| {
            *w.heads.borrow_mut().get_mut("two").unwrap() += PAGE;
        }),
        ("refused", |w| w.refusing.borrow_mut().push(1)),
        ("unread", |w| w.down.borrow_mut().push("y")),
        ("to be rebuilt", |w| w.stored.borrow_mut()[1] = crashed()),
        ("blocked for good", |w| {
            w.stored.borrow_mut()[1].state = Some("failed".into())
        }),
    ];
    for (name, change) in changes {
        let world = busy(20);
        // What does not change while the schedule runs.
        let shares = ["database", "sessions", "share", "none"];
        let early = shares.iter().any(|word| name.ends_with(word));
        if early {
            change(&world);
        }
        during(&world, async |_| {
            begin(&world).await;
            if !early {
                change(&world);
                seconds(2).await;
            }
            world.append("two");
            seconds(10).await;
            assert_eq!(world.count("run b beside a"), 0, "{name}");
            assert_eq!(world.count("run b"), 0, "{name}");
            assert_eq!(world.count("step b"), 0, "{name}");
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_group_whose_last_turn_was_long_or_failed_has_the_first_turn() {
    for fails in [true, false] {
        let world = busy(20);
        during(&world, async |_| {
            seconds(30).await;
            world.noted();
            // So often that it is not due again before group a begins.
            let failures = if fails { 4 } else { 0 };
            for _ in 0..failures {
                let failed = RunReply::Failed(Cause::Database);
                world.runs.borrow_mut().push((1, failed));
            }
            world.slow.set((!fails).then_some((1, LONG_TURN)));
            world.append_a("b", "two");
            while world.count("run b") < failures.max(1) {
                sleep(Duration::from_millis(100)).await;
            }
            sleep(world.slow.get().map_or(world.took.get(), |_| LONG_TURN)).await;
            world.slow.set(Some((0, Duration::from_secs(20))));
            begin_long(&world).await;
            world.append("two");
            seconds(5).await;
            assert_eq!(world.count("run b beside a"), 0, "{fails}");
            assert_eq!(world.count("run c beside a"), 1, "{fails}");
            // The next one was short, so it may again.
            seconds(20).await;
            assert_eq!(world.count("run b"), 1, "{fails}");
            begin(&world).await;
            world.append("two");
            seconds(5).await;
            assert_eq!(world.count("run b beside a"), 1, "{fails}");
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn one_that_waits_for_a_database_keeps_those_behind_it_from_it() {
    for (holds_of_c, runs) in [("z", 1), ("y", 0)] {
        let world = busy(20);
        {
            let mut shares = world.shares.borrow_mut();
            shares[1].as_mut().unwrap().holds.push("x");
            shares[2].as_mut().unwrap().holds = vec![holds_of_c];
        }
        during(&world, async |_| {
            begin(&world).await;
            // Group b waits for a's database, before c.
            world.append("two");
            seconds(10).await;
            assert_eq!(world.count("run b beside a"), 0);
            assert_eq!(world.count("run c beside a"), runs, "{holds_of_c}");
            seconds(20).await;
            assert_eq!(order(&world).len(), 3);
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn a_group_goes_after_the_one_it_waits_for_beside_another_too() {
    let world = busy(20);
    world.awaiting.set(true);
    during(&world, async |_| {
        begin(&world).await;
        world.append("two");
        seconds(5).await;
        assert_eq!(order(&world), ["a", "c beside a", "b beside a"]);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_rebuild_found_beside_another_has_its_steps_in_the_first_turn() {
    let world = busy(10);
    world.awaiting.set(true);
    world.steps.borrow_mut().push((1, Step::Completed));
    during(&world, async |_| {
        begin(&world).await;
        world.took.set(Duration::from_millis(500));
        world.append("two");
        while world.count("run c beside a") == 0 {
            sleep(Duration::from_millis(10)).await;
        }
        // Before its rows are looked at again.
        sleep(Duration::from_millis(200)).await;
        world.stored.borrow_mut()[1] = crashed();
        seconds(5).await;
        assert_eq!(world.count("step b") + world.count("run b beside a"), 0);
        seconds(10).await;
        assert_eq!(world.count("step b"), 1);
        assert_eq!(world.recoveries(), [Recovery::Recovered]);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_schedule_that_stops_ends_both_turns_and_begins_none() {
    let world = busy(20);
    during(&world, async |_| {
        begin(&world).await;
        world.took.set(Duration::from_secs(5));
        world.append("two");
        while world.count("run b beside a") == 0 {
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    assert!(world.running.borrow().is_empty());
    for (line, times) in [
        ("publish a 1 \"caught-up\"", 1),
        ("publish b 1 \"caught-up\"", 1),
        ("run c beside a", 0),
        ("run c", 0),
    ] {
        assert_eq!(world.count(line), times, "{line}");
    }
}
