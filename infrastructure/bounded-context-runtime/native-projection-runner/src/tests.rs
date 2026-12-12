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
