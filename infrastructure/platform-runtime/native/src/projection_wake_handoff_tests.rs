use super::*;

const GROUP: &str = "identity.founders";

fn wake(intent_id: &str, required_position: i64) -> ProjectionWakeDemand<'_> {
    ProjectionWakeDemand {
        intent_id,
        required_position,
    }
}

#[test]
fn only_a_live_wake_for_a_known_projection_parks_its_poll_runner() {
    use ProjectionPollPresence::NoReleasableHolder;
    use WakeHandoffRequest::{Ignored, Parked};
    let mut handoffs = ProjectionWakeHandoffs::new([GROUP, "discovery.search"], 50);
    assert_eq!(
        handoffs.request("unregistered", wake("wake", 1), 70, 20, NoReleasableHolder),
        Ignored
    );
    assert_eq!(
        handoffs.request(GROUP, wake("wake", 1), 20, 20, NoReleasableHolder),
        Ignored
    );
    assert_eq!(
        handoffs.request(GROUP, wake("wake", 1), 30, 20, NoReleasableHolder),
        Parked
    );
    assert!(handoffs.blocks_new_acquisition(GROUP, 29, false));
    assert!(!handoffs.blocks_new_acquisition("discovery.search", 29, false));
    assert!(!handoffs.blocks_new_acquisition(GROUP, 29, true));
    assert!(!handoffs.blocks_new_acquisition(GROUP, 30, false));
    assert!(!handoffs.complete(GROUP, wake("wake", 1), 30));
}

#[test]
fn an_old_receipt_cannot_clear_a_new_generation_or_another_wake() {
    use ProjectionPollPresence::Active;
    use WakeHandoffRequest::{Ignored, Parked};
    let mut handoffs = ProjectionWakeHandoffs::new([GROUP], 50);
    let old = wake("primary", 9_007_199_254_740_993);
    let newer = wake("primary", 9_007_199_254_740_994);
    let second = wake("second", newer.required_position);
    assert_eq!(handoffs.request(GROUP, old, 100, 0, Active), Parked);
    assert_eq!(handoffs.request(GROUP, newer, 100, 10, Active), Parked);
    assert_eq!(handoffs.request(GROUP, old, 200, 11, Active), Ignored);
    assert_eq!(handoffs.request(GROUP, newer, 200, 11, Active), Ignored);
    assert_eq!(handoffs.request(GROUP, second, 100, 12, Active), Parked);
    assert!(!handoffs.complete(GROUP, old, 13));
    assert!(handoffs.should_yield(GROUP, 13));
    assert!(!handoffs.complete(GROUP, second, 13));
    assert!(handoffs.blocks_new_acquisition(GROUP, 13, false));
    assert!(handoffs.complete(GROUP, newer, 13));
    assert!(!handoffs.should_yield(GROUP, 13));
    assert!(!handoffs.blocks_new_acquisition(GROUP, 13, false));
}

#[test]
fn duplicate_delivery_does_not_extend_the_wakes_original_deadline() {
    let mut handoffs = ProjectionWakeHandoffs::new([GROUP], 50);
    let demand = wake("wake", 1);
    handoffs.request(GROUP, demand, 25, 0, ProjectionPollPresence::Active);
    assert_eq!(
        handoffs.request(GROUP, demand, 100, 20, ProjectionPollPresence::Active),
        WakeHandoffRequest::Ignored
    );
    assert!(!handoffs.should_yield(GROUP, 25));
    assert!(!handoffs.blocks_new_acquisition(GROUP, 25, false));
}

#[test]
fn arriving_during_acquisition_returns_an_unused_lease_but_not_a_retained_holder() {
    let mut handoffs = ProjectionWakeHandoffs::new([GROUP], 50);
    handoffs.request(
        GROUP,
        wake("wake", 1),
        200,
        0,
        ProjectionPollPresence::Active,
    );
    assert_eq!(
        handoffs.after_acquire(GROUP, 1, true),
        WakeAcquireAction::ReleaseFreshLease
    );
    assert_eq!(
        handoffs.after_acquire(GROUP, 1, false),
        WakeAcquireAction::RunPass
    );
    assert!(handoffs.should_yield(GROUP, 1));
    assert_eq!(
        handoffs.finish_pass(GROUP, 2, 3, || panic!(
            "do not consult the no-work policy during a handoff"
        )),
        WakePassDisposition {
            release_lease: true,
            nudge_scheduler: false
        }
    );
    assert!(!handoffs.should_yield(GROUP, 2));
    assert!(handoffs.blocks_new_acquisition(GROUP, 3, false));
}

#[test]
fn a_successful_pass_crossing_the_cap_starts_a_new_turn_at_release_not_acquisition() {
    let mut handoffs = ProjectionWakeHandoffs::new([GROUP], 100);
    use ProjectionPollPresence::NoReleasableHolder;
    handoffs.request(GROUP, wake("first", 1), 300, 0, NoReleasableHolder);
    handoffs.request(GROUP, wake("surviving", 2), 300, 70, NoReleasableHolder);
    assert!(handoffs.blocks_new_acquisition(GROUP, 99, false));
    assert!(!handoffs.blocks_new_acquisition(GROUP, 100, false));
    assert_eq!(
        handoffs.after_acquire(GROUP, 100, true),
        WakeAcquireAction::RunPass
    );
    assert!(handoffs.should_yield(GROUP, 100));
    assert_eq!(
        handoffs.finish_pass(GROUP, 130, 3, || true),
        WakePassDisposition {
            release_lease: true,
            nudge_scheduler: false
        }
    );
    handoffs.request(GROUP, wake("late", 3), 300, 155, NoReleasableHolder);
    assert!(handoffs.blocks_new_acquisition(GROUP, 210, false));
    assert!(!handoffs.blocks_new_acquisition(GROUP, 230, false));
    assert!(handoffs.complete(GROUP, wake("late", 3), 230));
}

#[test]
fn failure_clears_the_yield_request_without_consuming_the_wake() {
    let mut handoffs = ProjectionWakeHandoffs::new([GROUP], 50);
    handoffs.request(
        GROUP,
        wake("first", 1),
        200,
        0,
        ProjectionPollPresence::Active,
    );
    handoffs.request(
        GROUP,
        wake("second", 2),
        200,
        5,
        ProjectionPollPresence::Active,
    );
    assert!(handoffs.should_yield(GROUP, 6));
    handoffs.finish_without_success(GROUP);
    assert!(!handoffs.should_yield(GROUP, 7));
    assert!(handoffs.blocks_new_acquisition(GROUP, 7, false));
    assert_eq!(
        handoffs.after_acquire(GROUP, 50, false),
        WakeAcquireAction::RunPass
    );
    assert!(handoffs.should_yield(GROUP, 50));
    assert_eq!(
        handoffs.finish_pass(GROUP, 51, 4, || false),
        WakePassDisposition {
            release_lease: true,
            nudge_scheduler: false
        }
    );
    assert!(handoffs.complete(GROUP, wake("second", 2), 51));
}

#[test]
fn idle_holder_handoff_and_completed_passes_preserve_release_and_nudge_distinction() {
    let mut handoffs = ProjectionWakeHandoffs::new([GROUP], 50);
    assert_eq!(
        handoffs.request(
            GROUP,
            wake("wake", 1),
            70,
            20,
            ProjectionPollPresence::IdleSuccessfulHolder
        ),
        WakeHandoffRequest::ReleaseIdleHolder
    );
    assert!(!handoffs.should_yield(GROUP, 20));
    assert!(handoffs.complete(GROUP, wake("wake", 1), 20));
    for (reschedule, nudge_scheduler) in [(false, false), (true, true)] {
        assert_eq!(
            handoffs.finish_pass(GROUP, 21, 0, || reschedule),
            WakePassDisposition {
                release_lease: true,
                nudge_scheduler
            }
        );
    }
    assert_eq!(
        handoffs.finish_pass(GROUP, 21, 1, || panic!(
            "productive passes nudge unconditionally"
        )),
        WakePassDisposition {
            release_lease: false,
            nudge_scheduler: true
        }
    );
}
