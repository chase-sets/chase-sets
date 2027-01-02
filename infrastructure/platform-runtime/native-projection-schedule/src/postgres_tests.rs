use super::*;
use crate::decide::{Member, Reset};

fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Each statement is the TypeScript worker's own, so both keep the same rows.
#[test]
fn the_statements_are_the_typescript_ones() {
    let control = words(include_str!("../../control-plane.ts"));
    // The same question about two leases at once, and who has them.
    let held_by_other = HELD_BY_OTHER
        .replace("sum(fencing_token)::bigint", "1")
        .replace("IN ($1, $2)", "= $1")
        .replace("$3", "$2");
    for statement in [PUBLISH, LEASE_HELD, DUE, LATE, &held_by_other] {
        assert!(control.contains(&words(statement)), "{statement}");
    }
    let signals = words(include_str!("../../work-signal-store.ts"));
    assert!(signals.contains(&words(CLEAR_READINESS)));

    let events = words(include_str!("../../../event-core-postgres/event-store.ts"));
    let head = events
        .replace("${key}", "$1")
        .replace("${table}", "$2")
        .replace("${isolation}", "");
    // The same statement, but for how long it waits.
    let patient = words(HEAD)
        .replace(
            "patience AS MATERIALIZED (SELECT set_config('lock_timeout', $3, true)), ",
            "",
        )
        .replace(" FROM patience", "");
    assert!(!patient.contains("patience") && head.contains(&patient));
    assert!(events.contains(&format!(
        "EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY = \"{APPEND_FENCE}\""
    )));

    let subscriptions = words(include_str!(
        "../../../bounded-context-runtime/subscription-store.ts"
    ))
    .replace(
        "${PROJECTION_RECOVERY_MARKERS_TABLE}",
        "event_projection_recovery_markers",
    )
    .replace(
        "${SUBSCRIPTION_CHECKPOINTS_TABLE}",
        "event_subscription_checkpoints",
    );
    assert!(subscriptions.contains(&words(APPLIED).replace("$1", "${projectionKeySql}")));
    let restore = RESTORE.replace("{applied}", "${subscriptionAppliedSql(\"$1\")}");
    assert!(subscriptions.contains(&words(&restore)));
}

fn address(schema: &str) -> Address<'_> {
    Address {
        url: "",
        database: "checkout",
        role: "worker",
        schema,
    }
}

#[test]
fn a_context_names_every_table_with_a_plain_schema() {
    let context = Context::new("checkout", address("checkout_1")).unwrap();
    for (sql, tables) in [(&context.statement, 8), (&context.restore, 3)] {
        assert_eq!(
            sql.matches(" event_").count(),
            0,
            "a table without its schema"
        );
        assert!(!sql.contains("{applied}"));
        assert_eq!(sql.matches("\"checkout_1\".event_").count(), tables);
    }
    for schema in ["", "Catalog", "a\"b", "a b", "a'b", "a.b"] {
        assert!(
            Context::new("checkout", address(schema)).is_none(),
            "{schema}"
        );
    }
}

fn row(kind: &str, name: &str, cells: &[&str]) -> Cells {
    let cells = cells
        .iter()
        .map(|cell| (*cell != "-").then(|| (*cell).to_owned()))
        .collect();
    (kind.into(), name.into(), cells)
}

#[test]
fn rows_are_matched_to_their_groups_by_name() {
    let group = Group {
        context: "checkout",
        projection: "cart",
        revision: 4,
        reset: Reset::Truncate,
        members: ["orders:v1", "offers:v1"]
            .map(|checkpoint| Member {
                checkpoint,
                source: "ordering",
                event_types: &[],
                cascade_budget: 0,
            })
            .into(),
        awaits: &[],
    };
    let started = "2026-12-28 01:02:03+00";
    let good = vec![
        row("head", "", &["12"]),
        row(
            "member",
            "offers:v1",
            &["-", "-", "-", "-", "0", "0", "false"],
        ),
        row(
            "member",
            "orders:v1",
            &["7", "6", "host-1", "3", "2", "1", "true"],
        ),
        row(
            "group",
            "cart",
            &["4", "rebuilding", "2", "3", "4", started],
        ),
    ];
    let read = parsed(&good, &[&group]).unwrap();
    assert_eq!(read.taken, 12);
    let [stored] = read.groups.as_slice() else {
        panic!("one group");
    };
    assert_eq!(stored.target_revision, Some(4));
    assert_eq!(stored.started_at.as_deref(), Some(started));
    assert_eq!(
        stored.members[0],
        StoredMember {
            position: Some(7),
            marker: Some(6),
            owner: Some("host-1".into()),
            token: Some(3),
            blocked: 2,
            poison: 1,
            emptied: true,
        }
    );
    assert_eq!(stored.members[1], StoredMember::default());

    assert!(parsed(&good[1..], &[&group]).is_none(), "no head");
    assert!(parsed(&good[..3], &[&group]).is_none(), "no group");
    let twice = [good.clone(), good[1..2].to_vec()].concat();
    assert!(parsed(&twice, &[&group]).is_none(), "one member twice");
    let mut odd = good.clone();
    odd[2].2[0] = Some("7x".into());
    assert!(parsed(&odd, &[&group]).is_none(), "not a number");
}

#[tokio::test(start_paused = true)]
async fn a_caller_waits_no_longer_than_its_limit_for_another_one() {
    let pooled = Pooled::new(address("checkout"));
    let _another = pooled.kept.lock().await;
    let limit = Duration::from_secs(2);
    let began = tokio::time::Instant::now();
    let asked = pooled.with(limit, async |_| Ok(())).await;
    assert_eq!(asked, Err(Cause::Deadline.into()));
    assert_eq!(began.elapsed(), limit);
}

#[test]
fn a_statement_has_a_limit_that_ends_with_its_transaction() {
    assert_eq!(
        begin(TICK_LIMIT),
        "BEGIN; SET LOCAL statement_timeout=5000; SET LOCAL idle_in_transaction_session_timeout=5000"
    );
    // 0 would mean no limit.
    assert!(begin(Duration::ZERO).contains("statement_timeout=1;"));
}
