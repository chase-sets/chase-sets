use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const PROJECTION_LENGTH: usize = 1175;
const PROJECTION_FNV: u64 = 0xb7c8_5a91_9435_b717;
const LEDGER_LENGTH: usize = 3313;
const LEDGER_FNV: u64 = 0xd000_9299_2f87_eb88;
const INSERT_LENGTH: usize = 2002;
const INSERT_FNV: u64 = 0x83ed_cc8e_4603_d359;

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

fn evaluation(listings: Value) -> Value {
    json!({
        "evaluationId": "ev_1",
        "sellerAccountId": "acc_1",
        "catalogItemId": "ci_1",
        "productId": "p_1",
        "evaluatedAt": AT,
        "listings": listings,
    })
}

fn write(listings: Value) -> Statement {
    match plan(&fact(EVALUATED, evaluation(listings))) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn outcome(listings: Value) -> Result<Option<Statement>, Stop> {
    plan(&fact(EVALUATED, evaluation(listings)))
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

/// Pricing declares a replay-only group over the one table, with no
/// revision of its own; its handler set is the forecast ledger module's own.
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
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "pricing-forecast-ledger-projection",
        handlers: buildForecastLedgerProjectionHandlers(deps.pool),
      }),"#
    ));
}

/// The statement is the incumbent's text. The handler, the entry derivation
/// and the insert function are pinned whole, so a change to any of them fails
/// until the port is revisited.
#[test]
fn the_statement_and_derivation_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    let ledger = include_str!("../../../domain/ledger.ts").replace("\r\n", "\n");
    let queries = include_str!("../../queries.ts").replace("\r\n", "\n");
    let start = queries
        .find("export async function insertForecastLedgerEntries")
        .unwrap();
    let end = start + queries[start..].find("\n}\n").unwrap() + 3;
    let insert = &queries[start..end];
    assert_eq!(insert.matches(&format!("`{INSERT_SQL}`,")).count(), 1);
    assert_eq!(
        [
            (projection.len(), fnv(&projection)),
            (ledger.len(), fnv(&ledger)),
            (insert.len(), fnv(insert)),
        ],
        [
            (PROJECTION_LENGTH, PROJECTION_FNV),
            (LEDGER_LENGTH, LEDGER_FNV),
            (INSERT_LENGTH, INSERT_FNV),
        ],
        "the forecast ledger handler changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_written() {
    assert_eq!(
        plan(&fact("pricing.repricing-policy.created", json!({}))),
        Ok(None)
    );
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(plan(&fact(EVALUATED, payload)), Err(Stop::Data));
    }
}

#[test]
fn an_emitted_price_and_a_shadow_become_entries() {
    let statement = write(json!([{
        "listingId": "lst_1",
        "quantity": 3,
        "outcome": "changed",
        "skipReason": null,
        "targetPriceAmount": "12.50",
        "anchor": { "goal": { "goalId": "g_1", "goalVersion": 2, "curveVersion": 7 } },
        "forecasts": { "sell-through": { "days": 14, "p": 0.25 } },
        "shadow": [
            {
                "goalId": "g_2", "goalVersion": 1, "curveVersion": null, "anchorIndex": 0,
                "skipped": null, "targetPriceAmount": "11.00"
            },
            { "goalId": "g_3", "goalVersion": 1, "anchorIndex": 1, "skipped": "no-anchor",
              "targetPriceAmount": null }
        ],
    }]));
    assert_eq!(statement.sql, INSERT_SQL);
    assert_eq!(
        statement.values,
        vec![
            s(r#"{"ev_1:lst_1:incumbent:g_1@2","ev_1:lst_1:shadow:g_2@1:0"}"#),
            s("9"),
            s(r#"{"ev_1","ev_1"}"#),
            s(r#"{"acc_1","acc_1"}"#),
            s(r#"{"ci_1","ci_1"}"#),
            s(r#"{"p_1","p_1"}"#),
            s(r#"{"lst_1","lst_1"}"#),
            s(r#"{"incumbent","shadow"}"#),
            s(r#"{"g_1","g_2"}"#),
            s(r#"{"2","1"}"#),
            s(r#"{"7",NULL}"#),
            s(r#"{"12.50","11.00"}"#),
            s(r#"{"3","3"}"#),
            s(r#"{"2026-12-01T00:00:00.000Z","2026-12-01T00:00:00.000Z"}"#),
            s(r#"{"{\"sell-through\":{\"days\":14,\"p\":0.25}}","{}"}"#),
        ]
    );
}

#[test]
fn only_a_changed_or_within_tolerance_price_with_a_goal_counts() {
    let goal = json!({ "goal": { "goalId": "g_1", "goalVersion": 1 } });
    let trace = |outcome: Value, skip: Value, target: Value, anchor: Value| {
        json!({
            "listingId": "lst_1",
            "outcome": outcome,
            "skipReason": skip,
            "targetPriceAmount": target,
            "anchor": anchor,
        })
    };
    let within = write(json!([trace(
        json!("skipped"),
        json!("within-tolerance"),
        json!("1.00"),
        goal.clone()
    )]));
    assert_eq!(within.values[0], s(r#"{"ev_1:lst_1:incumbent:g_1@1"}"#));
    for listing in [
        trace(
            json!("skipped"),
            json!("halted"),
            json!("1.00"),
            goal.clone(),
        ),
        trace(
            json!("notify-only"),
            json!(null),
            json!("1.00"),
            goal.clone(),
        ),
        trace(json!("changed"), json!(null), json!(null), goal.clone()),
        trace(json!("changed"), json!(null), json!("1.00"), json!(null)),
        trace(
            json!("changed"),
            json!(null),
            json!("1.00"),
            json!({ "goal": null }),
        ),
        trace(
            json!("changed"),
            json!(null),
            json!("1.00"),
            json!({ "goal": 0 }),
        ),
        trace(
            json!("changed"),
            json!(null),
            json!("1.00"),
            json!({ "goal": "" }),
        ),
        trace(json!("changed"), json!(null), json!("1.00"), json!("goal")),
        json!("lst_1"),
        json!(7),
        json!([]),
    ] {
        assert_eq!(outcome(json!([listing])), Ok(None), "{listing}");
    }
    assert_eq!(outcome(json!([])), Ok(None));
}

/// `undefined !== null`, so a price without a target binds NULL and
/// PostgreSQL refuses it on both sides; a truthy goal that is not an object
/// reads undefined members.
#[test]
fn absent_members_render_as_javascript_does() {
    let statement = write(json!([{
        "outcome": "changed",
        "anchor": { "goal": true },
        "shadow": [{ "skipped": null, "goalId": null, "anchorIndex": null }],
    }]));
    assert_eq!(
        statement.values[0],
        s(r#"{"ev_1::incumbent:undefined@undefined","ev_1::shadow:null@undefined:"}"#)
    );
    assert_eq!(statement.values[6], s("{NULL,NULL}"));
    assert_eq!(statement.values[8], s("{NULL,NULL}"));
    assert_eq!(statement.values[11], s("{NULL,NULL}"));
    assert_eq!(statement.values[12], s("{NULL,NULL}"));
    assert_eq!(statement.values[14], s(r#"{"{}","{}"}"#));
}

#[test]
fn numbers_booleans_and_quotes_are_rendered_and_escaped() {
    let statement = write(json!([{
        "listingId": "a\"b\\c",
        "quantity": 1e21,
        "outcome": "changed",
        "targetPriceAmount": 3.10,
        "anchor": { "goal": { "goalId": true, "goalVersion": 2.0, "curveVersion": -0.0 } },
        "forecasts": null,
        "shadow": null,
    }]));
    assert_eq!(
        statement.values[0],
        s(r#"{"ev_1:a\"b\\c:incumbent:true@2"}"#)
    );
    assert_eq!(statement.values[6], s(r#"{"a\"b\\c"}"#));
    assert_eq!(statement.values[8], s(r#"{"true"}"#));
    assert_eq!(statement.values[9], s(r#"{"2"}"#));
    assert_eq!(statement.values[10], s(r#"{"0"}"#));
    assert_eq!(statement.values[11], s(r#"{"3.1"}"#));
    assert_eq!(statement.values[12], s(r#"{"1e+21"}"#));
    assert_eq!(statement.values[14], s(r#"{"{}"}"#));
}

#[test]
fn a_throw_in_the_derivation_quarantines() {
    let mut payload = evaluation(json!([]));
    payload.as_object_mut().unwrap().remove("listings");
    assert_eq!(
        plan(&fact(EVALUATED, payload)),
        Err(Stop::Poison("listings"))
    );
    for listings in [json!(null), json!("x"), json!({ "flatMap": 1 }), json!(3)] {
        assert_eq!(outcome(listings), Err(Stop::Poison("listings")));
    }
    assert_eq!(outcome(json!([null])), Err(Stop::Poison("listing")));
    for shadow in [json!("x"), json!(0), json!(false), json!({})] {
        assert_eq!(
            outcome(json!([{ "shadow": shadow }])),
            Err(Stop::Poison("shadow"))
        );
    }
    assert_eq!(
        outcome(json!([{ "shadow": [null] }])),
        Err(Stop::Poison("shadow"))
    );
    // A shadow that is not an object, or not skipped exactly by null, is passed over.
    assert_eq!(
        outcome(json!([{ "shadow": [1, "x", [], { "targetPriceAmount": "1" }] }])),
        Ok(None)
    );
}

/// An object or array rendered into an entry id or bound as a column element
/// stalls, but a throw anywhere in the evaluation still quarantines it.
#[test]
fn rendered_objects_stall_unless_the_evaluation_throws() {
    let priced = |goal: Value| json!({ "listingId": "lst_1", "outcome": "changed", "targetPriceAmount": "1", "anchor": { "goal": goal } });
    assert_eq!(
        outcome(json!([priced(
            json!({ "goalId": { "a": 1 }, "goalVersion": 1 })
        )])),
        Err(Stop::StringOf("goalId"))
    );
    assert_eq!(
        outcome(json!([priced(
            json!({ "goalId": "g", "goalVersion": [1] })
        )])),
        Err(Stop::StringOf("goalVersion"))
    );
    assert_eq!(
        outcome(json!([
            priced(json!({ "goalId": { "a": 1 } })),
            { "shadow": "x" }
        ])),
        Err(Stop::Poison("shadow"))
    );
    assert_eq!(
        outcome(json!([priced(
            json!({ "goalId": "g", "curveVersion": { "v": 1 } })
        )])),
        Err(Stop::ArrayBind("curveVersion"))
    );
    assert_eq!(
        outcome(json!([priced(json!({ "goalId": "g" })), { "shadow": [null] }])),
        Err(Stop::Poison("shadow"))
    );
    let mut payload = evaluation(json!([priced(json!({ "goalId": "g" }))]));
    payload["sellerAccountId"] = json!(["acc"]);
    assert_eq!(
        plan(&fact(EVALUATED, payload.clone())),
        Err(Stop::ArrayBind("sellerAccountId"))
    );
    payload["evaluationId"] = json!({});
    assert_eq!(
        plan(&fact(EVALUATED, payload)),
        Err(Stop::StringOf("evaluationId"))
    );
}
