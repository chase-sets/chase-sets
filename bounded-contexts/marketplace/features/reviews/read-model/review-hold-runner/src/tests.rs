use super::*;

/// The incumbent handler file and its summary refresh, pinned whole so a
/// change to any bind fails here until it is mirrored.
const HOLD_LENGTH: usize = 3643;
const HOLD_FNV: u64 = 0x6ad7_f311_9c44_c791;
const SUMMARY_LENGTH: usize = 4163;
const SUMMARY_FNV: u64 = 0x9acd_47ac_d842_e2c2;

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_incumbent_is_pinned_whole() {
    let hold = include_str!("../../hold-projection.ts").replace("\r\n", "\n");
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    let from = projection
        .find("export async function refreshReviewSummary(")
        .unwrap();
    let to = from + projection[from..].find("\n}\n").unwrap() + 3;
    let summary = &projection[from..to];
    assert_eq!(
        [(hold.len(), fnv(&hold)), (summary.len(), fnv(summary))],
        [(HOLD_LENGTH, HOLD_FNV), (SUMMARY_LENGTH, SUMMARY_FNV)],
        "the review hold handler or the summary refresh changed: revisit the port"
    );
}
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.review-hold-ord_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn transition() -> Value {
    json!({
        "orderId": "ord_1",
        "activeSupportRequestIds": ["sr_1", "sr_2"],
        "heldDirections": ["buyer-to-seller"],
        "holdStartedAt": "2026-11-30T00:00:00.000Z",
        "lifecycleAt": AT,
    })
}

fn with(extra: Value) -> Value {
    let mut base = transition();
    for (k, v) in extra.as_object().unwrap() {
        base[k] = v.clone();
    }
    base
}

fn planned(payload: Value) -> Plan {
    match plan(&fact(PLACED, payload)) {
        Ok(Some(plan)) => plan,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:marketplace:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:marketplace.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Marketplace's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Marketplace declares a truncating group over the hold pages at the default
/// revision; its handler set is the review runtime's own, over the hold
/// streams.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "marketplace-review-hold-projection",
        handlers: buildReviewHoldProjectionHandlers(deps.db),
        streamPrefixes: ["marketplace.review-hold-"],
      }),"#
    ));
}

/// The statements are the incumbent's text, so an edit there fails here.
#[test]
fn the_statements_are_the_incumbents() {
    let hold = include_str!("../../hold-projection.ts");
    for sql in [HOLD_SQL, REVIEWS_SQL] {
        assert!(hold.contains(&format!("`{sql}`,")), "{sql}");
    }
    let summary = include_str!("../../projection.ts");
    assert!(summary.contains(&format!(
        "`{SUMMARY_SQL}`,\n    [subjectAccountId, updatedAt],"
    )));
    for (kind, count) in [
        // Declared once and registered once.
        ("reviewHoldEventTypes", 2),
        (
            "String(event.globalPosition ?? event.streamVersion ?? 0)",
            1,
        ),
        ("data.holdStartedAt === null ? data.lifecycleAt : null", 1),
        (
            "new Set(affected.rows.map((row) => row.subject_account_id))",
            1,
        ),
        (
            "await refreshReviewSummary(db, subjectAccountId, data.lifecycleAt);",
            1,
        ),
        ("if (!stored.rows[0]) return;", 1),
    ] {
        assert_eq!(hold.matches(kind).count(), count, "{kind}");
    }
    for kind in EVENT_TYPES {
        assert!(hold.contains(&format!("\"{kind}\",")), "{kind}");
    }
}

#[test]
fn a_transition_binds_as_node_postgres_does() {
    let plan = planned(transition());
    assert_eq!(
        plan.hold,
        vec![
            s("ord_1"),
            s(r#"{"sr_1","sr_2"}"#),
            s(r#"{"buyer-to-seller"}"#),
            s("2026-11-30T00:00:00.000Z"),
            None,
            s("9"),
            s(AT),
        ]
    );
    assert_eq!(
        plan.reviews,
        vec![s("ord_1"), s(r#"{"buyer-to-seller"}"#), s(AT), s("9")]
    );
    assert_eq!(plan.updated_at, s(AT));
}

#[test]
fn only_a_stored_null_start_releases() {
    let released = planned(with(json!({ "holdStartedAt": null })));
    assert_eq!(released.hold[3], None);
    assert_eq!(released.hold[4], s(AT));
    let mut missing = transition();
    missing.as_object_mut().unwrap().remove("holdStartedAt");
    let missing = planned(missing);
    assert_eq!((&missing.hold[3], &missing.hold[4]), (&None, &None));
    let released_without_time = planned(json!({ "orderId": "ord_1", "holdStartedAt": null }));
    assert_eq!(released_without_time.hold[4], None);
}

#[test]
fn arrays_render_as_node_postgres_array_literals() {
    let render = |v: Value| bind(Some(&v), "x");
    assert_eq!(render(json!([])), Ok(s("{}")));
    assert_eq!(
        render(json!(["a\"b", "c\\d", "", null, 1.5, true, ["e", null]])),
        Ok(s(r#"{"a\"b","c\\d","",NULL,"1.5","true",{"e",NULL}}"#))
    );
    assert_eq!(render(json!([{ "a": 1 }])), Err(Stop::Unrendered("x")));
    assert_eq!(render(json!([[{ "a": 1 }]])), Err(Stop::Unrendered("x")));
    // Scalars bind as their own text, which the array placeholder then parses.
    assert_eq!(render(json!("{a}")), Ok(s("{a}")));
    assert_eq!(render(json!(7)), Ok(s("7")));
    assert_eq!(render(json!(false)), Ok(s("false")));
    assert_eq!(render(json!(null)), Ok(None));
    assert_eq!(bind(None, "x"), Ok(None));
    assert_eq!(render(json!({ "a": 1 })), Err(Stop::Unrendered("x")));
}

#[test]
fn every_value_is_planned_before_any_write() {
    for (key, value) in [
        ("orderId", json!({ "id": 1 })),
        ("activeSupportRequestIds", json!([{ "id": 1 }])),
        ("heldDirections", json!({ "a": 1 })),
        ("holdStartedAt", json!({ "at": 1 })),
        ("lifecycleAt", json!({ "at": 1 })),
    ] {
        assert!(
            matches!(
                plan(&fact(PLACED, with(json!({ key: value })))),
                Err(Stop::Unrendered(_))
            ),
            "{key}"
        );
    }
    for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
        assert_eq!(plan(&fact(PLACED, payload)), Err(Stop::Data));
    }
}

#[test]
fn each_hold_type_plans_and_others_are_skipped() {
    for kind in EVENT_TYPES {
        assert!(
            matches!(plan(&fact(kind, transition())), Ok(Some(_))),
            "{kind}"
        );
    }
    assert_eq!(
        plan(&fact("marketplace.review.submitted", json!(null))),
        Ok(None)
    );
}

#[test]
fn subjects_are_distinct_in_first_returned_order() {
    assert_eq!(
        subjects(vec![
            s("acc_b"),
            s("acc_a"),
            s("acc_b"),
            None,
            s("acc_a"),
            None
        ]),
        vec![s("acc_b"), s("acc_a"), None]
    );
    assert!(subjects(vec![]).is_empty());
}
