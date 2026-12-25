use super::*;

#[test]
fn quarantines_every_confirmed_rejection_the_incumbent_does_not_retry() {
    use chase_sets_bounded_context_runtime::SubscriptionHandlerFailureKind::{
        Permanent, Transient,
    };
    // infrastructure/event-core-postgres/types.ts: POSTGRES_RETRYABLE_TRANSIENT_CODES
    // plus isPgConnectionLevelError; subscriptions.ts poisons every other rejection.
    for (code, message, expected) in [
        ("23514", "check constraint violated", Permanent),
        ("23505", "duplicate key", Permanent),
        ("P0001", "raised", Permanent),
        ("22003", "numeric field overflow", Permanent),
        ("22001", "value too long", Permanent),
        ("54000", "index row size exceeds maximum", Permanent),
        ("42501", "permission denied", Permanent),
        ("25P02", "current transaction is aborted", Permanent),
        ("40001", "could not serialize access", Transient),
        ("40P01", "deadlock detected", Transient),
        ("55P03", "could not obtain lock", Transient),
        (
            "57014",
            "canceling statement due to statement timeout",
            Transient,
        ),
        ("08006", "connection failure", Transient),
        (
            "57P01",
            "terminating connection due to administrator command",
            Transient,
        ),
        (
            "25P03",
            "terminating connection due to idle-in-transaction timeout",
            Transient,
        ),
        (
            "57P05",
            "terminating connection due to idle-session timeout",
            Transient,
        ),
    ] {
        assert_eq!(rejection_kind(code, message), expected, "{code}");
    }
}

pub(crate) fn fixture() -> Replay {
    Replay {
        subscription: "fixture.sub",
        projection: "fixture-projection",
        source: "source",
        target: "fixture",
        version: 9,
        revision: 2,
        checkpoint: "fixture-projection:source:v9",
        lease: "projection-group:fixture.fixture-projection",
        event_types: &["sample"],
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Bounded {
            budget: NonZeroU32::new(500).unwrap(),
        },
        statement_seconds: NonZeroU32::new(120).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: NonZeroU32::new(120),
        pass_timeout: Duration::from_secs(160),
        rejected: "rejected",
        interrupted: "interrupted",
    }
}

#[test]
fn validates_derived_keys_and_compiles_only_typed_limits() {
    let mut replay = fixture();
    assert!(
        replay
            .generation_sql()
            .unwrap()
            .contains("r.projection_revision=2 ")
    );
    assert!(
        replay
            .begin_sql()
            .ends_with("SET LOCAL transaction_timeout='120s'")
    );
    assert!(
        !Replay {
            checkpoint: "fixture-projection:source:v8",
            ..replay
        }
        .valid()
    );
    assert!(
        !Replay {
            lease: "other",
            ..replay
        }
        .valid()
    );
    replay.target = "fixture'";
    replay.lease = "projection-group:fixture'.fixture-projection";
    assert!(replay.generation_sql().is_none());
}

#[test]
fn recovery_resets_replays_or_refuses_like_the_incumbent() {
    use recovery::{Generation, GroupState, Step, decide};
    let state =
        |s: &str, rebuilding: Option<i64>, target: Option<i32>, revision: Option<i32>| GroupState {
            generation: Some(Generation {
                state: s.into(),
                rebuilding,
                target_revision: target,
                started_at: rebuilding.map(|_| "2026-12-15 00:00:00+00".into()),
            }),
            revision,
        };
    let healthy = state("active", None, None, Some(2));
    assert_eq!(decide(2, &healthy, false), Step::Current);
    // A crash-truncated recovery marker, an older or missing revision.
    assert_eq!(decide(2, &healthy, true), Step::Reset);
    assert_eq!(
        decide(2, &state("failed", None, Some(2), Some(2)), true),
        Step::Refuse
    );
    assert_eq!(
        decide(2, &state("active", None, None, Some(1)), false),
        Step::Reset
    );
    assert_eq!(
        decide(2, &state("active", None, None, None), false),
        Step::Reset
    );
    // This revision's unfinished rebuild continues; an older one, or one a
    // crash interrupted (its recovery marker truncated), restarts.
    assert_eq!(
        decide(2, &state("rebuilding", Some(7), Some(2), Some(2)), false),
        Step::Replay(7)
    );
    assert_eq!(
        decide(2, &state("rebuilding", Some(7), Some(2), Some(2)), true),
        Step::Reset
    );
    assert_eq!(
        decide(2, &state("rebuilding", Some(7), Some(2), Some(1)), false),
        Step::Replay(7)
    );
    assert_eq!(
        decide(2, &state("rebuilding", Some(7), Some(1), Some(1)), false),
        Step::Reset
    );
    // Never another build's newer revision, an untargeted rebuild or an unbootstrapped group.
    assert_eq!(
        decide(2, &state("active", None, None, Some(3)), false),
        Step::Refuse
    );
    assert_eq!(
        decide(2, &state("rebuilding", Some(7), Some(3), Some(2)), false),
        Step::Refuse
    );
    assert_eq!(
        decide(2, &state("rebuilding", Some(7), None, Some(2)), false),
        Step::Refuse
    );
    assert_eq!(
        decide(2, &state("rebuilding", None, Some(2), Some(2)), false),
        Step::Refuse
    );
    assert_eq!(
        decide(2, &state("active", Some(7), None, Some(2)), false),
        Step::Refuse
    );
    assert_eq!(
        decide(2, &state("unknown", None, None, Some(2)), false),
        Step::Refuse
    );
    assert_eq!(
        decide(
            2,
            &GroupState {
                generation: None,
                revision: Some(2)
            },
            true
        ),
        Step::Refuse
    );
    // A new database: no build has bootstrapped the group, so its first rebuild starts.
    let fresh = GroupState {
        generation: None,
        revision: None,
    };
    assert_eq!(decide(2, &fresh, false), Step::Reset);
    assert_eq!(decide(2, &fresh, true), Step::Reset);
    assert_eq!(decide(u32::MAX, &healthy, false), Step::Refuse);
}

#[test]
fn a_lost_zero_checkpoint_reads_the_ledger_as_the_incumbent_does() {
    let incumbent = include_str!("../../subscription-store.ts");
    let read = incumbent
        .split_once("const subscriptionAppliedSql = (projectionKeySql: string) => `")
        .and_then(|(_, rest)| rest.split_once('`'))
        .expect("the incumbent's applied read")
        .0
        .replace("${projectionKeySql}", "$1");
    let read = read.split_whitespace().collect::<Vec<_>>().join(" ");
    let read = read.replace("( ", "(").replace(" )", ")");
    assert!(
        recovery::ZERO_CHECKPOINT_LOST.contains(&read),
        "the native read differs from: {read}"
    );
}

#[test]
fn rebuilding_generation_is_fenced_on_this_revision() {
    assert_eq!(
        fixture().rebuilding_generation_sql().unwrap(),
        "SELECT g.rebuilding_generation FROM event_projection_group_generations g WHERE g.target_context_name='fixture' AND g.projection_name='fixture-projection' AND g.state='rebuilding' AND g.target_projection_revision=2 AND g.started_at=$1::text::timestamptz FOR SHARE OF g"
    );
    let mut replay = fixture();
    replay.projection = "fixture'";
    assert!(replay.rebuilding_generation_sql().is_none());
}

#[test]
fn each_reset_kind_completes_its_rebuild_like_the_incumbent() {
    use recovery::{COMPLETE_CUTOVER, Reset, SETTLE};
    assert_eq!(Reset::ReplayOnly.complete_sql(), SETTLE);
    assert_eq!(Reset::GenerationCutover.complete_sql(), COMPLETE_CUTOVER);
    // markRevisionSynced settles a truncating group as it does a replay-only one.
    assert_eq!(Reset::TruncateOwnedTables.complete_sql(), SETTLE);
    // Both fence the same rebuild token with the same parameters.
    let fence = "WHERE generation.target_context_name = $1 AND generation.projection_name = $2 AND generation.state = 'rebuilding' AND generation.rebuilding_generation = $3 AND generation.started_at = $5::text::timestamptz AND generation.target_projection_revision = $4";
    assert!(SETTLE.ends_with(fence));
    assert!(COMPLETE_CUTOVER.ends_with(fence));
    // Only a cutover keeps the generation it replaces, for 7 days.
    assert!(COMPLETE_CUTOVER.contains("previous_generation = generation.active_generation, previous_generation_retain_until = now() + interval '7 days'"));
    assert!(!SETTLE.contains("previous_generation"));
}
