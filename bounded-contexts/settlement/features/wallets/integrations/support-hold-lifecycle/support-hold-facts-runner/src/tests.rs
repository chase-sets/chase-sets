use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const LATER: &str = "2026-12-02T10:00:00+02:00";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "support.support-request-sup_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// `base` with members replaced; a member given as null is stored null.
fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn without(mut base: Value, member: &str) -> Value {
    base.as_object_mut().unwrap().remove(member).unwrap();
    base
}

fn request() -> Value {
    json!({
        "supportRequestId": "sup_1", "orderId": " ord_1 ", "buyerAccountId": "acc_b",
        "sellerAccountId": "\u{feff}acc_s", "flowType": "item-not-received", "openedAt": AT,
        "holdId": "ignored", "description": "kept out",
    })
}

fn opened(extra: Value) -> Fact {
    fact(REQUEST_OPENED, with(request(), extra))
}

fn resolved(resolution: Value) -> Fact {
    let payload = json!({ "supportRequestId": "sup_1", "resolution": resolution });
    fact(REQUEST_RESOLVED, payload)
}

fn resolution(kind: Value) -> Fact {
    resolved(json!({ "resolutionType": kind, "resolvedAt": LATER }))
}

fn closed(at: Value) -> Fact {
    let payload = json!({ "supportRequestId": "sup_1", "closedAt": at });
    fact(REQUEST_CLOSED, payload)
}

fn decided(history: &[Fact], row: &Fact) -> Result<Option<(&'static str, Value)>, Stop> {
    decide(history, &command(row)?.unwrap())
}

/// The hold as its opened case placed it.
fn placed() -> Fact {
    let (kind, payload) = decided(&[], &opened(json!({}))).unwrap().unwrap();
    fact(kind, payload)
}

fn routing() -> Value {
    json!({
        "factSchemaVersion": 1, "holdId": "hold_1", "supportRequestId": "sup_1",
        "orderId": "ord_1", "buyerAccountId": "acc_b", "sellerAccountId": "acc_s",
        "flowType": "item-not-received", "occurredAt": AT,
    })
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1, "{list}");
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let s = named(&contract, "runners");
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(REPLAY.event_types));
    assert_eq!(CHECKPOINT, format!("{PROJECTION}:{}:v1", REPLAY.source));
    assert_eq!(LEASE, format!("projection-group:settlement.{PROJECTION}"));
    let g = named(&context, "projectionGroups");
    assert!(g.get("handlerKind").is_none());
    assert_eq!(g["sideEffectOnly"], json!(true));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(g["sourceContextNames"], json!([REPLAY.source]));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let common = include_str!("../../../../../../support/runtime-support/common.ts");
    let pins = [
        (
            include_str!("../../support-hold-lifecycle-reaction.ts"),
            "",
            "",
            0xffdf_7ea8_37cb_9bb5,
        ),
        (
            include_str!("../../support-hold-lifecycle-runtime.ts"),
            "",
            "",
            0x9c98_d2ec_4968_0746,
        ),
        (include_str!("../../support-hold-lifecycle.ts"), "", "", 0xb1c1_0f98_e96a_66a0),
        (
            include_str!("../../../support-source/support-source-projection.ts"),
            "export function createSettlementSupportHoldId(",
            "function fraudHoldSourceId(",
            0xcd2e_a345_e865_db8f,
        ),
        (
            common,
            "export function normalizeRequiredText(",
            "export function normalizeOptionalText(",
            0x958c_6081_0f57_cb94,
        ),
        (
            common,
            "export function ensureIsoTimestamp(",
            "export function normalizeMoneyAmount(",
            0x952e_6409_6848_bbd8,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn an_opened_case_places_its_hold_once() {
    let row = opened(json!({}));
    assert_eq!(
        command(&row).unwrap().unwrap().stream,
        "settlement.support-hold-lifecycle-hold_1"
    );
    assert_eq!(decided(&[], &row), Ok(Some((PLACED, routing()))));
    let ended = |kind| [placed(), fact(kind, json!({}))];
    for history in [&[placed()][..], &ended(RELEASED), &ended(CONSUMED)] {
        assert_eq!(decided(history, &row), Ok(None));
    }
    // A hold already placed is left alone before anything else is read.
    let blank = opened(json!({ "orderId": " ", "openedAt": 5 }));
    assert_eq!(decided(&[placed()], &blank), Ok(None));
}

#[test]
fn a_hold_is_named_by_its_case_without_one_prefix() {
    for (request, hold) in [
        ("sup_1", "hold_1"),
        ("sup_sup_1", "hold_sup_1"),
        ("case-1", "hold_case-1"),
        ("SUP_1", "hold_SUP_1"),
        (" sup_1", "hold_ sup_1"),
        ("sup_1 \u{feff}", "hold_1"),
        ("sup_", "hold_"),
        ("", "hold_"),
    ] {
        let row = opened(json!({ "supportRequestId": request }));
        let command = command(&row).unwrap().unwrap();
        assert_eq!(command.hold, hold);
        assert_eq!(
            command.stream,
            format!("settlement.support-hold-lifecycle-{hold}")
        );
    }
}

#[test]
fn a_refund_consumes_the_hold_and_any_other_resolution_releases_it() {
    for refund in REFUNDS {
        let row = resolution(json!(format!(" {refund}\n")));
        assert_eq!(
            decided(&[placed()], &row),
            Ok(Some((
                CONSUMED,
                with(
                    routing(),
                    json!({ "occurredAt": LATER, "resolutionType": refund })
                )
            )))
        );
    }
    for other in ["no-refund", "Full-Refund", "", " "] {
        assert_eq!(
            decided(&[placed()], &resolution(json!(other))),
            Ok(Some((
                RELEASED,
                with(
                    routing(),
                    json!({ "occurredAt": LATER, "releaseReason": "support-resolved" })
                )
            )))
        );
    }
    for unread in [Value::Null, json!(5), json!(["full-refund"])] {
        assert_eq!(
            decided(&[placed()], &resolution(unread)),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn a_closed_or_cancelled_case_releases_the_hold() {
    let payload = json!({ "supportRequestId": "sup_1", "cancelledAt": LATER, "closedAt": AT });
    for (kind, reason, at) in [
        (REQUEST_CLOSED, "support-closed", AT),
        (REQUEST_CANCELLED, "support-cancelled", LATER),
    ] {
        assert_eq!(
            decided(&[placed()], &fact(kind, payload.clone())),
            Ok(Some((
                RELEASED,
                with(
                    routing(),
                    json!({ "occurredAt": at, "releaseReason": reason })
                )
            )))
        );
    }
}

/// An end that finds no active hold is a no-op before its other members are
/// read, but not before the handler reads what the command needs.
#[test]
fn an_end_without_an_active_hold_decides_nothing() {
    let over = [placed(), fact(CONSUMED, json!({}))];
    for history in [&[][..], &over] {
        for row in [
            resolution(json!("full-refund")),
            resolved(json!("text")),
            resolved(json!({})),
            closed(json!("not read")),
            closed(json!(5)),
        ] {
            assert_eq!(decided(history, &row), Ok(None));
        }
        assert_eq!(command(&resolved(Value::Null)), Err(Stop::Poison));
    }
    let payload = json!({ "supportRequestId": "sup_1" });
    assert_eq!(
        command(&fact(REQUEST_RESOLVED, payload)),
        Err(Stop::Poison)
    );
}

/// A later placed fact is the routing an end carries, as it stands.
#[test]
fn the_last_placed_fact_routes_the_end() {
    let again = |extra| {
        [
            placed(),
            fact(RELEASED, json!({})),
            fact(PLACED, with(routing(), extra)),
        ]
    };
    let moved = again(json!({ "holdId": " hold_2 ", "flowType": "other", "extra": 1 }));
    assert_eq!(
        decided(&moved, &closed(json!(LATER))),
        Ok(Some((
            RELEASED,
            with(
                routing(),
                json!({
                    "holdId": "hold_2", "flowType": "other", "occurredAt": LATER,
                    "releaseReason": "support-closed",
                })
            )
        )))
    );
    for member in ["holdId", "orderId", "flowType"] {
        for stored in [Value::Null, json!(" "), json!(5)] {
            let history = again(json!({ member: stored }));
            assert_eq!(
                decided(&history, &closed(json!(LATER))),
                Err(Stop::Poison),
                "{member}"
            );
        }
    }
}

#[test]
fn a_member_that_is_not_text_or_is_blank_quarantines() {
    for member in [
        "supportRequestId",
        "orderId",
        "buyerAccountId",
        "sellerAccountId",
        "flowType",
    ] {
        for value in [Value::Null, json!("\u{feff} "), json!(5), json!(["x"])] {
            let row = opened(json!({ member: value }));
            assert_eq!(decided(&[], &row), Err(Stop::Poison), "{member}");
        }
        let row = fact(REQUEST_OPENED, without(request(), member));
        assert_eq!(decided(&[], &row), Err(Stop::Poison), "{member}");
    }
    for id in [Value::Null, json!(1), json!(["sup_1"])] {
        let payload = json!({ "supportRequestId": id, "closedAt": AT });
        assert_eq!(command(&fact(REQUEST_CLOSED, payload)), Err(Stop::Poison));
    }
}

/// What `Date.parse` makes of each value was read from V8.
#[test]
fn a_time_is_kept_as_it_stands_or_refused() {
    for kept in [AT, LATER, "2026-12-01 10:00:00+00"] {
        let (_, payload) = decided(&[placed()], &closed(json!(kept))).unwrap().unwrap();
        assert_eq!(payload["occurredAt"], json!(kept));
    }
    for refused in [
        Value::Null,
        json!(true),
        json!({}),
        json!(""),
        json!("  "),
    ] {
        assert_eq!(
            decided(&[placed()], &closed(refused)),
            Err(Stop::Poison)
        );
    }
    let absent = fact(REQUEST_CLOSED, json!({ "supportRequestId": "sup_1" }));
    assert_eq!(decided(&[placed()], &absent), Err(Stop::Poison));
    for stalled in [json!(5), json!([AT]), json!("2 Dec 2026"), json!("2026-12-01")] {
        assert_eq!(decided(&[placed()], &closed(stalled)), Err(Stop::Time));
    }
    // A blank member throws before the time is read.
    let row = opened(json!({ "flowType": " ", "openedAt": 5 }));
    assert_eq!(decided(&[], &row), Err(Stop::Poison));
}

#[test]
fn a_stored_fact_the_aggregate_does_not_know_quarantines() {
    for odd in [
        fact("settlement.support-hold.archived.v1", json!({})),
        fact(RELEASED, json!([])),
        fact(PLACED, json!("text")),
    ] {
        assert_eq!(
            decided(&[placed(), odd], &opened(json!({}))),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn another_type_passes_by_and_a_payload_that_is_no_object_stalls() {
    let escalated = fact("support.support-request.escalated", json!([]));
    assert_eq!(command(&escalated), Ok(None));
    for kind in EVENT_TYPES {
        for payload in [json!([]), json!("text"), Value::Null] {
            assert_eq!(command(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}
