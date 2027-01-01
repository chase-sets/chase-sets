use super::*;
use chase_sets_projection_schedule::decide::{Member, Reset, StoredMember};
use std::cell::Cell;

const KEYS: [&str; 2] = ["items:catalog:v1", "items:pricing:v1"];

fn group(members: usize) -> Group {
    let member = |i: usize| Member {
        checkpoint: KEYS[i],
        source: ["catalog", "pricing"][i],
        event_types: &[],
        cascade_budget: 0,
    };
    Group {
        context: "discovery",
        projection: "items",
        revision: 2,
        reset: Reset::Truncate,
        members: (0..members).map(member).collect(),
        awaits: &[],
    }
}

/// The rows of a group of two: rebuilding its third generation, or whole in it.
fn rows(whole: bool, at: [i64; 2], blocked: i64) -> Stored {
    let member = |(i, at): (usize, i64)| StoredMember {
        position: Some(at),
        marker: Some(at),
        blocked: if i == 0 { blocked } else { 0 },
        ..StoredMember::default()
    };
    Stored {
        revision: Some(2),
        state: Some(if whole { "active" } else { "rebuilding" }.into()),
        active: Some(if whole { 3 } else { 2 }),
        rebuilding: (!whole).then_some(3),
        target_revision: (!whole).then_some(2),
        started_at: (!whole).then(|| "2027-01-01 00:00:00+00".into()),
        members: at.into_iter().enumerate().map(member).collect(),
    }
}

struct One {
    group: Group,
    gate: Gate,
    reply: Result<&'static str, Cause>,
    asked: RefCell<Vec<String>>,
    /// Whether the gate was held when it was asked.
    kept: Cell<bool>,
    /// The schedule recovers the group.
    recovering: Cell<bool>,
}

impl One {
    fn new(members: usize, reply: Result<&'static str, Cause>) -> Self {
        Self {
            group: group(members),
            gate: Gate::default(),
            reply,
            asked: RefCell::default(),
            kept: Cell::new(false),
            recovering: Cell::new(false),
        }
    }
}

impl Target for &One {
    fn group(&self) -> &Group {
        &self.group
    }

    fn verbs(&self) -> Verbs {
        Verbs {
            rebuild: "items.rebuild",
            retry: "items.retry",
        }
    }

    async fn hold(&self) -> Option<MutexGuard<'_, ()>> {
        match self.recovering.get() {
            true => None,
            false => self.gate.hold().await,
        }
    }

    async fn ask(&self, request: &str) -> Result<String, Cause> {
        self.asked.borrow_mut().push(request.into());
        let free = tokio::time::timeout(Duration::from_secs(1), self.gate.hold());
        self.kept.set(free.await.is_err());
        self.reply.map(Into::into)
    }
}

struct Known {
    stored: RefCell<Option<Stored>>,
    heads: Result<Option<i64>, Cause>,
    log: RefCell<Vec<String>>,
}

impl Known {
    fn new(stored: Stored) -> Self {
        Self {
            stored: RefCell::new(Some(stored)),
            heads: Ok(Some(40)),
            log: RefCell::default(),
        }
    }
}

impl Rows for Known {
    async fn stored(&self, _: &Group) -> Result<Stored, Failure> {
        self.stored
            .borrow()
            .clone()
            .ok_or_else(|| Cause::Connect.into())
    }

    async fn head(&self, _: &str) -> Result<Option<i64>, Failure> {
        self.heads.map_err(Into::into)
    }

    async fn clear_ready(&self, _: &Group) -> Result<(), Failure> {
        self.log.borrow_mut().push("clear".into());
        Ok(())
    }

    async fn record_ready(&self, _: &Group, member: usize, at: i64) -> Result<(), Failure> {
        self.log.borrow_mut().push(format!("ready {member} {at}"));
        Ok(())
    }
}

#[tokio::test(start_paused = true)]
async fn a_rebuild_is_begun_once_and_seen_through_by_the_schedule() {
    let one = One::new(2, Ok("recovery usr 7 reset\n"));
    let known = Known::new(rows(false, [0, 0], 0));
    let requests = Requests::new(vec![&one], &known);
    assert_eq!(requests.rebuild(0, false).await, Called::Begun);
    assert!(one.kept.get(), "the schedule could have met it");
    assert!(requests.targets[0].gate.hold().await.is_some());
    assert_eq!(requests.rebuild(0, true).await, Called::Begun);
    known.stored.replace(None);
    assert_eq!(requests.rebuild(0, true).await, Called::Begun);
    known.stored.replace(Some(rows(true, [41, 40], 0)));
    assert_eq!(requests.rebuild(0, true).await, Called::Done);
    assert_eq!(*one.asked.borrow(), ["items.rebuild"]);
    assert_eq!(*known.log.borrow(), ["clear"]);
}

#[tokio::test(start_paused = true)]
async fn a_group_whole_after_one_step_is_recorded_here() {
    let one = One::new(2, Ok("recovery usr 7 completed 41 40\n"));
    let known = Known::new(rows(true, [41, 40], 0));
    let requests = Requests::new(vec![&one], &known);
    assert_eq!(requests.rebuild(0, false).await, Called::Done);
    assert_eq!(*known.log.borrow(), ["clear", "ready 0 41", "ready 1 40"]);

    let known = Known::new(rows(false, [41, 40], 0));
    let requests = Requests::new(vec![&one], &known);
    assert_eq!(requests.rebuild(0, false).await, failed(UNSETTLED));
}

#[tokio::test(start_paused = true)]
async fn only_a_blocked_stream_that_keeps_a_finished_replay_open_ends_it() {
    let one = One::new(2, Ok("recovery usr 7 replayed 3\n"));
    let known = Known::new(rows(false, [40, 39], 1));
    let requests = Requests::new(vec![&one], &known);
    assert_eq!(requests.rebuild(0, false).await, Called::Begun);
    assert_eq!(requests.rebuild(0, true).await, Called::Begun);
    known.stored.replace(Some(rows(false, [40, 40], 1)));
    assert_eq!(requests.rebuild(0, true).await, failed(BLOCKED));

    // The host refuses the first step of one that is held open already.
    let one = One::new(2, Ok("failed\n"));
    let requests = Requests::new(vec![&one], &known);
    assert_eq!(requests.rebuild(0, false).await, failed(BLOCKED));
}

#[tokio::test(start_paused = true)]
async fn a_first_step_that_does_not_begin_one_is_told_as_it_is() {
    let known = Known::new(rows(true, [40, 40], 0));
    for (reply, called) in [
        (Ok("contended\n"), Called::Held),
        (Ok("recovery usr 7 current\n"), failed(NOT_RESET)),
        (Ok("failed\n"), failed(STEP_FAILED)),
        (Ok("overrun\n"), failed(STEP_OVERRAN)),
        (Ok("waiting\n"), failed(STEP_WAITS)),
        (Err(Cause::Host), failed(STEP_FAILED)),
    ] {
        let one = One::new(2, reply);
        let requests = Requests::new(vec![&one], &known);
        assert_eq!(requests.rebuild(0, false).await, called, "{reply:?}");
    }
    assert!(known.log.borrow().is_empty());
}

/// An operation that lost its claim after the first step meets this with its next one.
#[tokio::test(start_paused = true)]
async fn a_rebuild_under_way_is_joined() {
    let ways = [(true, "", 0), (false, "contended\n", 1)];
    let resets = [
        (Reset::Truncate, failed(BLOCKED)),
        (Reset::Cutover, Called::Begun),
    ];
    for ((recovering, reply, asked), (reset, blocked)) in ways
        .into_iter()
        .flat_map(|way| resets.clone().map(|reset| (way, reset)))
    {
        let mut one = One::new(2, Ok(reply));
        one.group.reset = reset;
        one.recovering.set(recovering);
        let known = Known::new(rows(false, [20, 0], 1));
        let requests = Requests::new(vec![&one], &known);
        assert_eq!(requests.rebuild(0, false).await, Called::Begun);
        known.stored.replace(Some(rows(false, [40, 40], 1)));
        assert_eq!(requests.rebuild(0, true).await, blocked);
        known.stored.replace(Some(rows(true, [40, 40], 0)));
        assert_eq!(requests.rebuild(0, true).await, Called::Done);
        assert_eq!(one.asked.borrow().len(), asked);

        // Without one, or without the ends of its sources, it is asked for again.
        assert_eq!(requests.rebuild(0, false).await, Called::Held);
        let known = Known {
            heads: Ok(None),
            ..Known::new(rows(false, [20, 0], 0))
        };
        let requests = Requests::new(vec![&one], &known);
        assert_eq!(requests.rebuild(0, false).await, Called::Held);

        // Nor is one of an older build, which the host begins anew.
        let older = Stored {
            target_revision: Some(1),
            ..rows(false, [20, 0], 0)
        };
        let known = Known::new(older);
        let requests = Requests::new(vec![&one], &known);
        assert_eq!(requests.rebuild(0, false).await, Called::Held);
    }
}

#[tokio::test(start_paused = true)]
async fn a_first_step_that_had_no_time_for_more_than_the_reset_has_begun_one() {
    let known = Known::new(rows(false, [0, 0], 0));
    for (reply, called) in [
        ("overrun\n", Called::Begun),
        ("waiting\n", Called::Begun),
        ("failed\n", failed(STEP_FAILED)),
    ] {
        for reset in [Reset::Truncate, Reset::Cutover] {
            let mut one = One::new(2, Ok(reply));
            one.group.reset = reset;
            let requests = Requests::new(vec![&one], &known);
            assert_eq!(requests.rebuild(0, false).await, called, "{reply:?}");
        }
    }
}

#[tokio::test(start_paused = true)]
async fn nothing_is_asked_while_appends_or_a_database_keep_the_heads_from_it() {
    let one = One::new(2, Ok("recovery usr 7 reset\n"));
    for (heads, called) in [(Ok(None), Called::Held), (Err(Cause::Connect), unread())] {
        let known = Known {
            heads,
            ..Known::new(rows(true, [40, 40], 0))
        };
        let requests = Requests::new(vec![&one], &known);
        assert_eq!(requests.rebuild(0, false).await, called);
    }
    assert!(one.asked.borrow().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_retry_names_its_stream_and_in_a_group_of_several_its_member() {
    let known = Known::new(rows(true, [40, 40], 1));
    for (members, key, request) in [
        (1, KEYS[0], "items.retry 612e31"),
        (2, KEYS[0], "items.retry 0 612e31"),
        (2, KEYS[1], "items.retry 1 612e31"),
    ] {
        let one = One::new(members, Ok("retry usr 7 3 2 resolved\n"));
        let requests = Requests::new(vec![&one], &known);
        assert_eq!(requests.reading(key), Some(0));
        assert_eq!(requests.retry(0, key, "a.1").await, Called::Done);
        assert_eq!(*one.asked.borrow(), [request]);
        assert!(one.kept.get());
    }
}

#[tokio::test(start_paused = true)]
async fn a_retry_is_over_unless_the_host_stopped_half_way() {
    let known = Known::new(rows(true, [40, 40], 1));
    for (reply, called) in [
        (Ok("retry usr 7 0 0 already-resolved\n"), Called::Done),
        (Ok("retry usr 7 1 0 transient\n"), Called::Done),
        (Ok("retry usr 7 1 0 poison\n"), Called::Done),
        (Ok("retry usr 7 1 0 deferred\n"), Called::Done),
        (Ok("retry usr 7 1 0 cascade\n"), Called::Begun),
        (Ok("retry usr 7 1 0 deadline\n"), Called::Begun),
        (Ok("contended\n"), Called::Held),
        (Ok("overrun\n"), failed(RETRY_OVERRAN)),
        (Ok("failed\n"), failed(RETRY_FAILED)),
        (Ok("retry usr 7 1 0 other\n"), failed(RETRY_FAILED)),
        (Ok("retry usr 7 1 0 resolved"), failed(RETRY_FAILED)),
        (Err(Cause::Deadline), failed(RETRY_FAILED)),
    ] {
        let one = One::new(1, reply);
        let requests = Requests::new(vec![&one], &known);
        assert_eq!(requests.retry(0, KEYS[0], "a.1").await, called, "{reply:?}");
    }
}

#[test]
fn a_group_is_found_by_its_name_its_context_and_its_checkpoints() {
    let one = One::new(2, Ok(""));
    let known = Known::new(rows(true, [40, 40], 0));
    let requests = Requests::new(vec![&one], &known);
    assert_eq!(requests.named("discovery", "items"), Some(0));
    assert_eq!(requests.named("catalog", "items"), None);
    assert_eq!(requests.of("discovery"), [0]);
    assert!(requests.of("catalog").is_empty());
    assert_eq!(requests.reading("other"), None);
    assert_eq!(requests.lease(0), "projection-group:discovery.items");
}
