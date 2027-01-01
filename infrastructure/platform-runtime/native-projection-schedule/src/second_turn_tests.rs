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
            let steps = world.count("step b") + world.count("step b beside a");
            assert_eq!(steps, 0, "{name}");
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
        for line in ["step b", "step b beside a", "run b beside a"] {
            assert_eq!(world.count(line), 0, "{line}");
        }
        seconds(10).await;
        assert_eq!(world.count("step b"), 1);
        assert_eq!(world.recoveries(), [Recovery::Recovered]);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_rebuild_that_needs_a_database_of_long_second_turns_gets_its_step_all_the_same() {
    let world = busy(5);
    world.may.set(Beside::Any);
    world.took.set(Duration::from_secs(5));
    // A step has the first turn alone, and group b needs c's database beside its own.
    let more = |w: &World| w.shares.borrow_mut()[1].as_mut().unwrap().holds.push("z");
    more(&world);
    world.steps.borrow_mut().push((1, Step::Completed));
    during(&world, async |_| {
        seconds(40).await;
        let (mut lost, mut waited) = (false, None);
        for second in 0..120 {
            for head in world.heads.borrow_mut().values_mut() {
                *head += PAGE;
            }
            // While both turns are others': a pass of its own would write its rows again.
            if !lost && second >= 30 && *world.running.borrow() == [0, 2] {
                world.noted();
                world.stored.borrow_mut()[1] = crashed();
                (lost, waited) = (true, Some(0));
            }
            seconds(1).await;
            let log = world.log.borrow();
            if lost && log.iter().any(|line| line.starts_with("step b")) {
                break;
            }
            waited = waited.map(|waited| waited + 1);
        }
        // For c's pass, and then for one of a that began meanwhile.
        assert!(waited.is_some_and(|waited| waited <= 20), "{waited:?}");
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

#[tokio::test(start_paused = true)]
async fn a_group_with_much_to_do_has_the_second_turn_once_none_with_little_wants_it() {
    for (may, runs) in [
        (Beside::Small, &["a", "c beside a"][..]),
        (Beside::Any, &["a", "c beside a", "b beside a"][..]),
    ] {
        let world = busy(20);
        world.may.set(may);
        // Group b is a page behind and c is not.
        during(&world, async |_| {
            seconds(30).await;
            let head = world.heads.borrow()["two"] + PAGE;
            world.heads.borrow_mut().insert("two", head);
            world.stored.borrow_mut()[2] = active(head - 1);
            begin_long(&world).await;
            seconds(5).await;
            assert_eq!(order(&world), runs, "{may:?}");
        })
        .await;
    }
}

#[tokio::test(start_paused = true)]
async fn the_first_turn_goes_to_one_that_needs_no_database_of_a_long_pass_beside_it() {
    let world = busy(20);
    world.may.set(Beside::Any);
    // Group c needs the database that b writes.
    world.shares.borrow_mut()[2].as_mut().unwrap().holds = vec!["y"];
    during(&world, async |_| {
        seconds(30).await;
        world.noted();
        world.slow.set(Some((1, Duration::from_secs(20))));
        world.took.set(Duration::from_secs(5));
        world.append("one");
        while world.count("run a") == 0 {
            sleep(Duration::from_millis(100)).await;
        }
        *world.heads.borrow_mut().get_mut("two").unwrap() += PAGE;
        while world.count("run b beside a") == 0 {
            sleep(Duration::from_millis(100)).await;
        }
        // Group a has more to do once its pass has ended, and comes after c, which waits for b.
        seconds(6).await;
        world.append("one");
        seconds(6).await;
        assert_eq!(order(&world), ["a", "b beside a", "a beside b"]);
        seconds(20).await;
        assert_eq!(world.count("run c") + world.count("run c beside a"), 1);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn one_that_waits_for_the_group_of_a_long_turn_gets_its_own_while_both_turns_stay_wanted() {
    let world = busy(5);
    world.may.set(Beside::Any);
    world.took.set(Duration::from_secs(5));
    // Group b asks for what c applied, so it needs c's database beside its own.
    world.awaiting.set(true);
    world.shares.borrow_mut()[1]
        .as_mut()
        .unwrap()
        .holds
        .push("z");
    during(&world, async |_| {
        seconds(40).await;
        world.noted();
        let (mut runs, mut waited, mut longest) = ([0; 3], 0, 0);
        for _ in 0..300 {
            // Every group always has more than a page to do.
            for head in world.heads.borrow_mut().values_mut() {
                *head += PAGE;
            }
            seconds(1).await;
            waited += 1;
            for run in order(&world) {
                let group = ["a", "b", "c"]
                    .iter()
                    .position(|name| run.starts_with(name));
                let group = group.unwrap();
                runs[group] += 1;
                if group == 1 {
                    longest = longest.max(waited);
                    waited = 0;
                }
            }
        }
        longest = longest.max(waited);
        // Its turn comes after one of c's, and c's after one of its own.
        assert!(longest <= 20, "{longest} s, {runs:?}");
        assert!(runs.iter().all(|runs| *runs >= 15), "{runs:?}");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn one_that_does_not_fit_beside_a_long_second_turn_is_not_passed_over_for_good() {
    // Group c needs the database that b writes, or more sessions than one beside it leaves.
    for (holds, sessions) in [("y", 3), ("z", 6)] {
        let world = busy(5);
        world.may.set(Beside::Any);
        world.took.set(Duration::from_secs(5));
        {
            let mut shares = world.shares.borrow_mut();
            let share = shares[2].as_mut().unwrap();
            (share.holds, share.sessions) = (vec![holds], sessions);
        }
        during(&world, async |_| {
            seconds(40).await;
            world.noted();
            let (mut runs, mut waited, mut longest) = ([0; 3], 0, 0);
            for _ in 0..300 {
                for head in world.heads.borrow_mut().values_mut() {
                    *head += PAGE;
                }
                seconds(1).await;
                waited += 1;
                for run in order(&world) {
                    let group = ["a", "b", "c"]
                        .iter()
                        .position(|name| run.starts_with(name));
                    let group = group.unwrap();
                    runs[group] += 1;
                    if group == 2 {
                        longest = longest.max(waited);
                        waited = 0;
                    }
                }
            }
            longest = longest.max(waited);
            assert!(longest <= 25, "{holds} {sessions}: {longest} s, {runs:?}");
            assert!(
                runs.iter().all(|runs| *runs >= 12),
                "{holds} {sessions}: {runs:?}"
            );
        })
        .await;
    }
}
