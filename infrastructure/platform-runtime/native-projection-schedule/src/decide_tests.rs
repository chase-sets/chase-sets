use super::*;

fn group(members: usize) -> Group {
    let keys = ["orders:v1", "offers:v1", "users:v1"];
    let sources = ["ordering", "marketplace", "identity"];
    Group {
        context: "checkout",
        projection: "cart",
        revision: 4,
        reset: Reset::Truncate,
        members: (0..members)
            .map(|i| Member {
                checkpoint: keys[i],
                source: sources[i],
                event_types: &[],
                cascade_budget: 0,
            })
            .collect(),
        awaits: &[],
    }
}

fn at(position: i64, token: i64) -> StoredMember {
    StoredMember {
        position: Some(position),
        marker: Some(position),
        owner: Some("host-1".into()),
        token: Some(token),
        ..StoredMember::default()
    }
}

fn serving(members: Vec<StoredMember>) -> Stored {
    Stored {
        revision: Some(4),
        state: Some("active".into()),
        active: Some(2),
        members,
        ..Stored::default()
    }
}

fn rebuilding(members: Vec<StoredMember>) -> Stored {
    Stored {
        state: Some("rebuilding".into()),
        rebuilding: Some(3),
        target_revision: Some(4),
        started_at: Some("2026-12-28 01:02:03.4+00".into()),
        ..serving(members)
    }
}

fn ran(token: i64, members: &[(i64, u64)]) -> Ran {
    Ran {
        owner: "host-1".into(),
        token,
        members: members
            .iter()
            .map(|(checkpoint, processed)| {
                Some(RanMember {
                    checkpoint: *checkpoint,
                    processed: *processed,
                })
            })
            .collect(),
        waits: false,
    }
}

const RECOVER: Standing = Standing::Recover { rebuild: None };

#[test]
fn an_active_group_with_its_markers_serves() {
    let group = group(2);
    let mut stored = serving(vec![at(7, 3), at(9, 3)]);
    assert_eq!(stored.standing(&group), Standing::Serving { generation: 2 });
    // Nothing was applied yet, so nothing is lost.
    stored.members[1] = StoredMember {
        marker: None,
        ..at(0, 3)
    };
    assert!(stored.members[1].zero_marker_missing());
    assert_eq!(stored.standing(&group), Standing::Serving { generation: 2 });
}

/// A raised version or an added source gives an active group a checkpoint no pass has saved.
#[test]
fn a_subscription_without_a_checkpoint_starts_at_the_first_event() {
    let new = StoredMember::default();
    assert!(new.zero_marker_missing() && !new.lost() && !new.sound());
    let marked = StoredMember {
        marker: Some(0),
        ..StoredMember::default()
    };
    assert!(!marked.zero_marker_missing() && !marked.lost() && !marked.sound());
    let resets = [Reset::Truncate, Reset::Cutover, Reset::Other];
    for (member, reset) in [new, marked]
        .iter()
        .flat_map(|m| resets.map(|reset| (m, reset)))
    {
        for (mut group, stored, heads) in [
            (group(1), serving(vec![member.clone()]), vec![6]),
            (
                group(2),
                serving(vec![at(7, 3), member.clone()]),
                vec![7, 6],
            ),
        ] {
            group.reset = reset;
            assert_eq!(stored.standing(&group), Standing::Serving { generation: 2 });
            let next = Seen::default().next(&group, &stored, &heads, false);
            assert_eq!(next, Next::Pass);
        }
    }
}

#[test]
fn a_checkpoint_that_went_missing_is_refused() {
    let group = group(1);
    let mut seen = Seen::default();
    seen.next(&group, &serving(vec![at(7, 3)]), &[7], true);
    let gone = serving(vec![StoredMember::default()]);
    assert_eq!(seen.next(&group, &gone, &[7], true), Next::Refuse);

    // Also one that had not moved yet.
    let before = serving(vec![at(0, 3)]);
    let mut seen = Seen::default();
    seen.next(&group, &before, &[0], true);
    assert_eq!(
        seen.confirm(&group, &before, &ran(4, &[(0, 0)]), &gone),
        Confirmed::Refused
    );
}

#[test]
fn the_first_pass_of_a_subscription_is_confirmed_by_the_checkpoint_it_saved() {
    let mut group = group(2);
    group.members[1].cascade_budget = 50;
    let marked = StoredMember {
        marker: Some(0),
        ..StoredMember::default()
    };
    let before = serving(vec![at(7, 3), StoredMember::default()]);
    let mut seen = Seen::default();
    seen.next(&group, &before, &[7, 9], true);
    let confirmed = |run: Ran, second: StoredMember| {
        let after = serving(vec![at(7, 3), second]);
        seen.clone().confirm(&group, &before, &run, &after)
    };
    let applied = |processed| Confirmed::Applied { processed };
    let both = |checkpoint, processed| ran(4, &[(7, 0), (checkpoint, processed)]);
    assert_eq!(confirmed(both(9, 5), at(9, 4)), applied(5));
    // A source without events, and an event that is still being applied.
    assert_eq!(confirmed(both(0, 0), at(0, 4)), applied(0));
    assert_eq!(confirmed(both(0, 50), marked.clone()), applied(50));
    let mut first_only = both(0, 0);
    first_only.members[1] = None;
    assert_eq!(confirmed(first_only.clone(), marked.clone()), applied(0));

    assert_eq!(confirmed(both(9, 5), marked), Confirmed::Refused);
    assert_eq!(confirmed(both(9, 60), at(9, 4)), Confirmed::Refused);
    assert_eq!(confirmed(both(9, 5), at(9, 3)), Confirmed::Refused);
    assert_eq!(confirmed(first_only, at(9, 4)), Confirmed::Refused);
}

#[test]
fn a_new_a_crashed_and_an_older_group_recover() {
    let group = group(1);
    let new = Stored {
        members: vec![StoredMember::default()],
        ..Stored::default()
    };
    assert_eq!(new.standing(&group), RECOVER);
    for marker in [None, Some(6)] {
        let crashed = serving(vec![StoredMember { marker, ..at(7, 3) }]);
        assert_eq!(crashed.standing(&group), RECOVER);
    }
    // The crash came before the first checkpoint, or before it moved.
    for position in [None, Some(0)] {
        let emptied = StoredMember {
            position,
            marker: None,
            emptied: true,
            ..at(0, 3)
        };
        assert!(emptied.lost() && !emptied.zero_marker_missing());
        for crashed in [
            serving(vec![emptied.clone()]),
            // Nothing its rebuild applied is left either, so it starts over.
            rebuilding(vec![emptied.clone()]),
        ] {
            assert_eq!(crashed.standing(&group), RECOVER);
            assert!(!crashed.settled(&group));
        }
    }
    let older = Stored {
        revision: Some(3),
        ..serving(vec![at(7, 3)])
    };
    assert_eq!(older.standing(&group), RECOVER);
}

#[test]
fn a_newer_revision_is_never_touched() {
    let group = group(1);
    let serving = Stored {
        revision: Some(5),
        ..serving(vec![at(7, 3)])
    };
    // Its marker is gone too, which would otherwise call for a reset.
    let crashed = Stored {
        members: vec![StoredMember {
            marker: None,
            ..at(7, 3)
        }],
        ..serving.clone()
    };
    let rebuilding = Stored {
        target_revision: Some(5),
        ..rebuilding(vec![at(7, 3)])
    };
    for stored in [serving, crashed, rebuilding] {
        assert_eq!(stored.standing(&group), Standing::Refused);
    }
}

#[test]
fn damaged_rows_are_refused() {
    let group = group(1);
    let good = serving(vec![at(7, 3)]);
    for damaged in [
        Stored {
            state: Some("failed".into()),
            ..good.clone()
        },
        Stored {
            active: Some(0),
            ..good.clone()
        },
        Stored {
            rebuilding: Some(3),
            ..good.clone()
        },
        Stored {
            revision: None,
            ..good.clone()
        },
        // A revision without a generation.
        Stored {
            state: None,
            active: None,
            ..good.clone()
        },
        Stored {
            rebuilding: Some(2),
            ..rebuilding(vec![at(7, 3)])
        },
        Stored {
            target_revision: None,
            ..rebuilding(vec![at(7, 3)])
        },
        // A marker past the checkpoint, and one whose checkpoint is gone.
        serving(vec![StoredMember {
            marker: Some(8),
            ..at(7, 3)
        }]),
        serving(vec![StoredMember {
            marker: Some(7),
            ..StoredMember::default()
        }]),
        serving(vec![at(7, 3), at(7, 3)]),
    ] {
        assert_eq!(damaged.standing(&group), Standing::Refused, "{damaged:?}");
    }
}

#[test]
fn only_a_rebuild_of_the_served_rows_can_be_held_open() {
    let mut group = group(2);
    let blocked = StoredMember {
        blocked: 1,
        ..at(9, 3)
    };
    let stored = rebuilding(vec![at(7, 3), blocked]);
    let rebuild = Rebuild {
        generation: 3,
        started_at: "2026-12-28 01:02:03.4+00".into(),
    };
    assert_eq!(stored.held_open(&group, &[7, 9]), Some(rebuild));
    // Behind where the sources ended before the first step.
    assert_eq!(stored.held_open(&group, &[8, 9]), None);
    let free = rebuilding(vec![at(7, 3), at(9, 3)]);
    assert_eq!(free.held_open(&group, &[7, 9]), None);
    let older = Stored {
        target_revision: Some(3),
        ..stored.clone()
    };
    assert_eq!(older.standing(&group), RECOVER);
    assert_eq!(older.held_open(&group, &[7, 9]), None);
    group.reset = Reset::Cutover;
    assert_eq!(stored.held_open(&group, &[7, 9]), None);
}

#[test]
fn a_recovered_group_is_active_at_this_revision() {
    let group = group(1);
    assert!(serving(vec![at(7, 3)]).settled(&group));
    // A source without events may have left no checkpoint.
    assert!(serving(vec![StoredMember::default()]).settled(&group));
    assert!(!rebuilding(vec![at(7, 3)]).settled(&group));
    let older = Stored {
        revision: Some(3),
        ..serving(vec![at(7, 3)])
    };
    assert!(!older.settled(&group));
}

#[test]
fn a_group_rests_until_a_source_grows_or_a_pass_is_due() {
    let group = group(2);
    let stored = serving(vec![at(7, 3), at(9, 3)]);
    let mut seen = Seen::default();
    assert_eq!(seen.next(&group, &stored, &[7, 9], true), Next::Pass);
    assert_eq!(seen.next(&group, &stored, &[7, 9], false), Next::Rest);
    assert_eq!(seen.next(&group, &stored, &[7, 10], false), Next::Pass);
    // A head that was not read cannot vouch for rest.
    assert_eq!(seen.next(&group, &stored, &[7], false), Next::Pass);
}

#[test]
fn positions_never_go_back_within_a_generation() {
    let group = group(1);
    let mut seen = Seen::default();
    assert_eq!(
        seen.next(&group, &serving(vec![at(7, 3)]), &[7], false),
        Next::Rest
    );
    let back = serving(vec![at(6, 4)]);
    assert_eq!(seen.next(&group, &back, &[7], false), Next::Refuse);
    // Another worker rebuilt the group.
    let rebuilt = Stored {
        active: Some(3),
        ..back.clone()
    };
    assert_eq!(seen.next(&group, &rebuilt, &[7], false), Next::Pass);
    assert_eq!(seen.next(&group, &back, &[7], false), Next::Refuse);
}

#[test]
fn a_pass_is_confirmed_by_the_rows_it_left() {
    let group = group(2);
    let before = serving(vec![at(7, 3), at(9, 3)]);
    let after = serving(vec![at(10, 4), at(9, 3)]);
    let run = ran(4, &[(10, 2), (9, 0)]);
    let mut seen = Seen::default();
    seen.next(&group, &before, &[10, 9], true);
    let mut good = seen.clone();
    assert_eq!(
        good.confirm(&group, &before, &run, &after),
        Confirmed::Applied { processed: 2 }
    );
    // The same reply again is not a later pass.
    assert_eq!(
        good.confirm(&group, &before, &run, &after),
        Confirmed::Refused
    );

    let mut stranger = after.clone();
    stranger.members[0].owner = Some("host-2".into());
    let mut older_fence = after.clone();
    older_fence.members[0].token = Some(3);
    let mut second_moved = after.clone();
    second_moved.members[1] = at(11, 4);
    let mut other_generation = after.clone();
    other_generation.active = Some(3);
    let mut unmoved = run.clone();
    unmoved.members[1] = None;
    let mut nothing_ran = run.clone();
    nothing_ran.members = vec![None, None];
    for (case, run, after) in [
        ("more than it moved", ran(4, &[(10, 4), (9, 0)]), &after),
        ("another checkpoint", ran(4, &[(11, 2), (9, 0)]), &after),
        ("not a later number", ran(3, &[(10, 2), (9, 0)]), &after),
        ("another owner", run.clone(), &stranger),
        ("an older number", run.clone(), &older_fence),
        ("another generation", run.clone(), &other_generation),
        ("a member that did not run moved", unmoved, &second_moved),
        ("no member ran", nothing_ran, &after),
        ("a member missing", ran(4, &[(10, 2)]), &after),
        (
            "a recovery due",
            run.clone(),
            &rebuilding(vec![at(10, 4), at(9, 3)]),
        ),
    ] {
        let confirmed = seen.clone().confirm(&group, &before, &run, after);
        assert_ne!(
            confirmed,
            Confirmed::Applied { processed: 2 },
            "{case}: {confirmed:?}"
        );
        assert!(!matches!(confirmed, Confirmed::Applied { .. }), "{case}");
    }
}

#[test]
fn a_cascade_may_apply_its_budget_without_moving() {
    let mut group = group(1);
    let stored = serving(vec![at(7, 3)]);
    let run = ran(4, &[(7, 50)]);
    let mut seen = Seen::default();
    seen.next(&group, &stored, &[8], true);
    assert_eq!(
        seen.clone().confirm(&group, &stored, &run, &stored),
        Confirmed::Refused
    );
    group.members[0].cascade_budget = 50;
    assert_eq!(
        seen.confirm(&group, &stored, &run, &stored),
        Confirmed::Applied { processed: 50 }
    );
}

/// An event that is written in pages over several passes: each pass but the last leaves the
/// checkpoint before it, and the group is due again at once.
#[test]
fn a_pass_that_leaves_an_event_half_written_is_applied_and_due_again() {
    let mut group = group(1);
    group.members[0].cascade_budget = 500;
    let stored = serving(vec![at(7, 3)]);
    let mut seen = Seen::default();
    for (token, processed) in [(4, 500), (5, 1)] {
        assert_eq!(seen.next(&group, &stored, &[8], false), Next::Pass);
        let run = ran(token, &[(7, processed)]);
        assert_eq!(
            seen.confirm(&group, &stored, &run, &stored),
            Confirmed::Applied { processed }
        );
    }
    assert_eq!(seen.next(&group, &stored, &[8], false), Next::Pass);
    let after = serving(vec![at(8, 6)]);
    assert_eq!(
        seen.confirm(&group, &stored, &ran(6, &[(8, 1)]), &after),
        Confirmed::Applied { processed: 1 }
    );
}

#[test]
fn a_pass_another_worker_followed_is_overtaken() {
    let group = group(1);
    let before = serving(vec![at(7, 3)]);
    let mut seen = Seen::default();
    seen.next(&group, &before, &[8], true);
    let after = serving(vec![at(12, 5)]);
    assert_eq!(
        seen.confirm(&group, &before, &ran(4, &[(8, 1)]), &after),
        Confirmed::Overtaken
    );
}

#[test]
fn a_pass_that_waited_while_another_worker_passed_is_confirmed() {
    let group = group(2);
    let before = serving(vec![at(7, 3), at(9, 3)]);
    let theirs = |position, token| StoredMember {
        owner: Some("host-2".into()),
        ..at(position, token)
    };
    let mut seen = Seen::default();
    seen.next(&group, &before, &[10, 11], true);
    let confirmed = |run: &Ran, after: Stored| seen.clone().confirm(&group, &before, run, &after);
    let all_theirs = serving(vec![theirs(10, 4), theirs(11, 4)]);
    let idle = ran(5, &[(10, 0), (11, 0)]);
    assert_eq!(
        confirmed(&idle, all_theirs.clone()),
        Confirmed::Applied { processed: 0 }
    );
    let mut first_only = idle.clone();
    first_only.members[1] = None;
    assert_eq!(
        confirmed(&first_only, all_theirs.clone()),
        Confirmed::Applied { processed: 0 }
    );
    // It says that it applied what the other did.
    let claims = ran(5, &[(10, 1), (11, 0)]);
    assert_eq!(confirmed(&claims, all_theirs), Confirmed::Refused);
    // Rows that moved under the number they had were not moved by a pass.
    let unleased = serving(vec![theirs(10, 3), theirs(11, 4)]);
    assert_eq!(confirmed(&idle, unleased), Confirmed::Refused);
}

#[test]
fn a_recovery_step_needs_a_later_number() {
    let mut seen = Seen::default();
    assert!(seen.outranks(3));
    assert!(!seen.outranks(3));
    assert!(!seen.outranks(2));
    assert!(seen.outranks(4));
}
