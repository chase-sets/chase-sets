//! The turns of a group whose event waits for another group's checkpoint, once that moves.
use super::*;

/// Group b waits until the checkpoint of c is there, whose passes another worker has.
fn waiting(until: i64) -> World {
    let world = World::new();
    world.awaiting.set(true);
    world.until.set(Some(until));
    world
}

fn elsewhere(passes: usize) -> impl Iterator<Item = (usize, RunReply)> {
    (0..passes).map(|_| (2, RunReply::Contended))
}

async fn noted(world: &World, line: &str) -> Instant {
    while world.count(line) == 0 {
        sleep(Duration::from_millis(1)).await;
    }
    Instant::now()
}

#[tokio::test(start_paused = true)]
async fn an_event_that_waits_is_asked_again_as_soon_as_the_awaited_group_has_passed_it() {
    let world = waiting(6);
    during(&world, async |_| {
        seconds(5).await;
        world.runs.borrow_mut().extend(elsewhere(13));
        world.append("two");
        // Its turns come every 5 s by then.
        let applied = noted(&world, "ready c 6").await;
        assert!(world.count("run b") >= 5);
        let followed = noted(&world, "ready b 6").await - applied;
        assert!(followed < Duration::from_millis(100), "{followed:?}");
        world.noted();
        seconds(60).await;
        assert_eq!(world.count("run b"), 0);
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn a_pass_that_fails_because_an_event_waits_is_asked_again_as_soon_too() {
    let world = waiting(7);
    world.refused.set(true);
    during(&world, async |_| {
        seconds(5).await;
        world.runs.borrow_mut().extend(elsewhere(13));
        world.append("two");
        world.append("two");
        let applied = noted(&world, "ready c 7").await;
        assert!(world.count("run b") >= 5);
        assert_eq!(world.stored.borrow()[1].members[0].position, Some(6));
        let followed = noted(&world, "ready b 7").await - applied;
        assert!(followed < Duration::from_millis(100), "{followed:?}");
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn an_awaited_checkpoint_brings_no_turn_until_it_is_past_the_group_that_waits() {
    let mut runs = Vec::new();
    for moves in [false, true] {
        let world = waiting(6);
        world.stored.borrow_mut()[2] = active(0);
        world.runs.borrow_mut().extend(elsewhere(1_000));
        world.append("two");
        during(&world, async |_| {
            for position in 1..=5 {
                seconds(7).await;
                if moves {
                    world.stored.borrow_mut()[2] = active(position);
                }
            }
            seconds(7).await;
            runs.push(world.count("run b"));
            // Another worker moves it past the event, which the next look at the rows finds.
            let began = Instant::now();
            world.stored.borrow_mut()[2] = active(6);
            let followed = noted(&world, "ready b 6").await - began;
            assert!(followed < Duration::from_millis(1_100), "{followed:?}");
        })
        .await;
    }
    assert_eq!(runs[0], runs[1]);
}

#[tokio::test(start_paused = true)]
async fn an_event_that_waits_for_something_else_has_few_turns_more_and_the_others_theirs() {
    let mut runs = Vec::new();
    // The awaited checkpoint stays where it is, or moves all the time.
    for moves in [false, true] {
        let world = waiting(i64::MAX);
        *world.heads.borrow_mut().get_mut("two").unwrap() = 100;
        world.stored.borrow_mut()[2] = active(20);
        world.took.set(Duration::from_millis(100));
        world.runs.borrow_mut().extend(elsewhere(1_000));
        during(&world, async |_| {
            seconds(20).await;
            world.noted();
            for second in 1..=60 {
                if moves {
                    world.stored.borrow_mut()[2] = active(20 + second);
                }
                world.append("one");
                seconds(1).await;
            }
            runs.push(["run a", "run b"].map(|line| world.count(line)));
        })
        .await;
    }
    let [[a, b], [a_moving, b_moving]] = runs[..] else {
        panic!("{runs:?}");
    };
    // At most one early turn after each that comes at the usual pace.
    assert!((b + 1..=2 * b).contains(&b_moving), "{runs:?}");
    assert!(a_moving + 1 >= a && a >= 28, "{runs:?}");
}

#[tokio::test(start_paused = true)]
async fn an_event_that_was_told_of_and_waits_is_asked_again_as_soon_too() {
    let world = World::new();
    world.awaiting.set(true);
    let ms = |n| sleep(Duration::from_millis(n));
    during(&world, async |_| {
        seconds(5).await;
        ms(100).await;
        world.append("two");
        world.looks.look_now("two");
        ms(400).await;
        assert_eq!(world.count("ready b 6"), 1);
        world.noted();
        // Less than a second after that turn, so that only being told of it brings the next.
        world.until.set(Some(7));
        world.runs.borrow_mut().extend(elsewhere(1));
        world.append("two");
        world.looks.look_now("two");
        ms(200).await;
        assert_eq!(world.count("run b"), 1);
        assert_eq!(world.count("ready b 7"), 0);
        // The next look at the rows finds this, 300 ms from here and before its second is over.
        world.stored.borrow_mut()[2] = active(7);
        ms(400).await;
        assert_eq!(world.count("ready b 7"), 1, "{:?}", world.noted());
    })
    .await;
}
