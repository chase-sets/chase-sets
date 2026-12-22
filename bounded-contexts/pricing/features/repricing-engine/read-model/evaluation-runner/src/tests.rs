use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const PROJECTION_LENGTH: usize = 2020;
const PROJECTION_FNV: u64 = 0xcae0_3a0c_5725_0cec;
const OUTCOMES_LENGTH: usize = 4766;
const OUTCOMES_FNV: u64 = 0x29fd_9737_724f_1dff;

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.repricing-policy-pol_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn evaluated(listings: Value) -> Value {
    json!({
        "schemaVersion": 1,
        "evaluationId": "ev_1",
        "policyId": "pol_1",
        "policyRevision": "3",
        "sellerAccountId": "acc_1",
        "catalogItemId": "ci_1",
        "productId": "p_1",
        "trigger": {
            "kind": "daily-drift-sweep",
            "eventId": "evt_t",
            "signalVersion": "7",
            "occurredAt": AT,
        },
        "listingsEvaluated": 1,
        "listingsChanged": 1,
        "listingsSkipped": 0,
        "listings": listings,
        "signalToEvaluationLatencyMs": 125,
        "evaluatedAt": AT,
    })
}

fn stop(payload: Value) -> Stop {
    let row = fact(EVALUATED, payload);
    match plan(&row) {
        Err(stop) => stop,
        Ok(other) => panic!("{other:?}"),
    }
}

/// The recompute's outcome once PostgreSQL would have taken the facts.
fn outcomes(listings: Value) -> Result<Statement, Stop> {
    let row = fact(EVALUATED, evaluated(listings));
    plan(&row).unwrap().unwrap().outcomes()
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// FNV-1a over the text, a stable fingerprint of the incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:pricing:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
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
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Pricing declares a replay-only group over the three tables at revision 2;
/// its handler set is the repricing engine's own.
#[test]
fn the_context_declares_the_reset_tables_and_revision() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert_eq!(groups[0]["projectionRevision"], json!(REPLAY.revision));
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "pricing-repricing-evaluation-projection",
        handlers: buildRepricingEvaluationProjectionHandlers(deps.db),
      }),"#
    ));
}

/// The digest reads the checkpoint this group settles.
#[test]
fn the_digest_reads_this_checkpoint() {
    let digest = include_str!("../../../api/activity-digest.ts").replace("\r\n", "\n");
    assert!(digest.contains(&format!("  projectionName: \"{PROJECTION}\",\n")));
}

/// The statements are the incumbent's text. The handler and the outcome
/// function are pinned whole, so a change to either fails until the port is
/// revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    let source = include_str!("../../listing-outcomes.ts").replace("\r\n", "\n");
    let start = source
        .find("export async function projectListingOutcomeFacts")
        .unwrap();
    let end = start + source[start..].find("\n}\n").unwrap() + 3;
    let outcomes = &source[start..end];
    let (_, columns) = source.split_once("const factColumns = `").unwrap();
    let (columns, _) = columns.split_once('`').unwrap();
    let expanded = outcomes.replace("${factColumns}", columns);
    assert_eq!(
        projection.matches(&format!("`{EVALUATION_SQL}`,")).count(),
        1
    );
    assert_eq!(expanded.matches(&format!("`{FACTS_SQL}`,")).count(), 1);
    assert_eq!(expanded.matches(&format!("`{OUTCOMES_SQL}`,")).count(), 1);
    assert_eq!(
        [
            (projection.len(), fnv(&projection)),
            (outcomes.len(), fnv(outcomes)),
        ],
        [
            (PROJECTION_LENGTH, PROJECTION_FNV),
            (OUTCOMES_LENGTH, OUTCOMES_FNV),
        ],
        "the repricing evaluation handler changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_written() {
    let other = fact("pricing.repricing-policy.created", json!({}));
    assert_eq!(plan(&other), Ok(None));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(stop(payload), Stop::Data);
    }
}

#[test]
fn an_evaluation_binds_its_row_facts_and_outcomes() {
    let listings = json!([
        { "listingId": "lst_1", "outcome": "changed", "clamps": { "floor": false } },
        { "listingId": "lst \"2\"\\", "outcome": "skipped", "clamps": { "floor": true } },
    ]);
    let traces = js::stringify(&listings);
    let row = fact(EVALUATED, evaluated(listings));
    let evaluation = plan(&row).unwrap().unwrap();
    assert_eq!(evaluation.row.sql, EVALUATION_SQL);
    assert_eq!(
        evaluation.row.values,
        [
            s("ev_1"),
            s("pol_1"),
            s("3"),
            s("acc_1"),
            s("ci_1"),
            s("p_1"),
            s("daily-drift-sweep"),
            s("evt_t"),
            s("7"),
            s("1"),
            s("1"),
            s("0"),
            s(&traces),
            s("125"),
            s(AT),
        ]
    );
    assert_eq!(evaluation.facts.sql, FACTS_SQL);
    assert_eq!(
        evaluation.facts.values,
        [
            s("ev_1"),
            s("acc_1"),
            s("pol_1"),
            s("ci_1"),
            s("p_1"),
            s(AT),
            s("9"),
            s(&traces),
        ]
    );
    let outcomes = evaluation.outcomes().unwrap();
    assert_eq!(outcomes.sql, OUTCOMES_SQL);
    assert_eq!(
        outcomes.values,
        [s(r#"{"lst_1","lst \"2\"\\"}"#), s(AT), s("ev_1")]
    );
}

/// Undefined and null bind NULL, and numbers and booleans their JavaScript
/// text; PostgreSQL decides what a column accepts.
#[test]
fn absent_and_primitive_values_render_as_node_postgres_sends_them() {
    let row = fact(
        EVALUATED,
        json!({
            "evaluationId": 5,
            "policyId": true,
            "policyRevision": 2.0,
            "sellerAccountId": null,
            "trigger": { "kind": false, "eventId": 1e21 },
            "listingsEvaluated": 1.5,
            "listingsChanged": "2",
            "listings": null,
        }),
    );
    let evaluation = plan(&row).unwrap().unwrap();
    assert_eq!(
        evaluation.row.values,
        [
            s("5"),
            s("true"),
            s("2"),
            None,
            None,
            None,
            s("false"),
            s("1e+21"),
            None,
            s("1.5"),
            s("2"),
            None,
            // A null listings is the JSON null, which PostgreSQL refuses to
            // expand; an absent one is SQL NULL.
            s("null"),
            None,
            None,
        ]
    );
    let mut absent = evaluated(json!([]));
    absent.as_object_mut().unwrap().remove("listings");
    let row = fact(EVALUATED, absent);
    let evaluation = plan(&row).unwrap().unwrap();
    assert_eq!(evaluation.row.values[12], None);
    assert_eq!(evaluation.facts.values[7], None);
}

/// Only an absent or null trigger throws; any other value has no such member,
/// so its columns bind NULL and PostgreSQL refuses them.
#[test]
fn a_missing_trigger_quarantines_before_a_stall() {
    let mut payload = evaluated(json!([]));
    payload["trigger"] = json!(null);
    assert_eq!(stop(payload.clone()), Stop::Poison("trigger"));
    payload["policyId"] = json!({ "a": 1 });
    assert_eq!(stop(payload.clone()), Stop::Poison("trigger"));
    payload.as_object_mut().unwrap().remove("trigger");
    assert_eq!(stop(payload), Stop::Poison("trigger"));
    for trigger in [json!("sweep"), json!(0), json!(false), json!([1])] {
        let mut payload = evaluated(json!([]));
        payload["trigger"] = trigger;
        let row = fact(EVALUATED, payload);
        let evaluation = plan(&row).unwrap().unwrap();
        assert_eq!(evaluation.row.values[6..9], [None, None, None]);
    }
}

#[test]
fn an_object_or_array_scalar_stalls() {
    for name in [
        "evaluationId",
        "policyId",
        "policyRevision",
        "sellerAccountId",
        "catalogItemId",
        "productId",
        "listingsEvaluated",
        "listingsChanged",
        "listingsSkipped",
        "signalToEvaluationLatencyMs",
        "evaluatedAt",
    ] {
        for value in [json!({ "a": 1 }), json!([1])] {
            let mut payload = evaluated(json!([]));
            payload[name] = value;
            assert_eq!(stop(payload), Stop::Bind(name));
        }
    }
    for name in ["kind", "eventId", "signalVersion"] {
        let mut payload = evaluated(json!([]));
        payload["trigger"][name] = json!([]);
        assert_eq!(stop(payload), Stop::Bind(name));
    }
}

#[test]
fn the_recompute_collects_listing_ids_after_the_facts() {
    assert_eq!(outcomes(json!([])).unwrap().values[0], s("{}"));
    assert_eq!(
        outcomes(json!([{ "listingId": 5 }, { "listingId": true }, {}, "x"]))
            .unwrap()
            .values[0],
        s(r#"{"5","true",NULL,NULL}"#)
    );
    for id in [json!({ "a": 1 }), json!(["lst_1"])] {
        assert_eq!(
            outcomes(json!([{ "listingId": id }])),
            Err(Stop::Bind("listingId"))
        );
    }
    // PostgreSQL refuses each of these in the first two statements.
    assert_eq!(outcomes(json!([null])), Err(Stop::Poison("listing")));
    for listings in [json!(null), json!("x"), json!({}), json!(3)] {
        assert_eq!(outcomes(listings), Err(Stop::Poison("listings")));
    }
}
