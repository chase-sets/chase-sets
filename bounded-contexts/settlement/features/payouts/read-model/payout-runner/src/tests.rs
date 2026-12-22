use super::*;
use serde_json::json;

/// The incumbent handlers, their display reference retry and the shared
/// derivation, pinned whole so a change to any bind fails here until it is
/// mirrored.
const PINS: [(&str, usize, u64); 3] = [
    ("projection.ts", 7858, 0x9f4f_68eb_578f_102d),
    ("display-reference.ts", 2286, 0xabc6_961e_9b6c_5121),
    (
        "primitives/display-reference.ts",
        4085,
        0xe2a1_ff92_cab8_46da,
    ),
];

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_incumbent_is_pinned_whole() {
    let sources = [
        include_str!("../../projection.ts"),
        include_str!("../../display-reference.ts"),
        include_str!("../../../../../../../contracts/primitives/display-reference.ts"),
    ];
    for ((name, length, hash), source) in PINS.into_iter().zip(sources) {
        let text = source.replace("\r\n", "\n");
        assert_eq!(
            (text.len(), fnv(&text)),
            (length, hash),
            "{name} changed: revisit the port"
        );
    }
}

const AT: &str = "2026-12-01T00:00:00.000Z";
const ULID: &str = "01JFXYZ8ABCDEFGHJKMNPQRSTV";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "settlement.payout-pyo_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Statement {
    match plan(&fact(kind, payload)) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:settlement:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:settlement.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Settlement's worker graph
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

/// Settlement declares a truncating group over the payout pages at the
/// default revision, built from the payout runtime's own handler set with the
/// context's default prefix.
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
        projectionName: "settlement-payout-projection",
        handlers: buildPayoutProjectionHandlers(deps.db),
      }),"#
    ));
}

/// The statements are the incumbent's text, in its handler order, so an edit
/// there fails here.
#[test]
fn the_statements_are_the_incumbents() {
    let source = include_str!("../../projection.ts").replace("\r\n", "\n");
    let mut at = 0;
    for sql in [
        REQUESTED_SQL,
        PROVIDER_REFERENCES_SQL,
        IN_TRANSIT_SQL,
        COMPLETED_SQL,
        FAILED_SQL,
    ] {
        let found = source[at..].find(&format!("`{sql}`,")).expect(sql);
        // Past the closing backtick and comma.
        at += found + sql.len() + 3;
    }
    assert!(!source[at..].contains('`'));
}

#[test]
fn a_request_binds_the_incumbents_values() {
    let statement = planned(
        REQUESTED,
        json!({
            "payoutId": format!("pyo_{ULID}"),
            "accountId": "acc_1",
            "amount": "10.00",
            "requestedAmount": "12.00",
            "feeAmount": "0.25",
            "netAmount": "11.75",
            "currencyCode": "USD",
            "destinationReference": "ba_1",
            "note": "weekly",
            "requestedAt": AT,
        }),
    );
    assert_eq!(statement.sql, REQUESTED_SQL);
    assert_eq!(
        statement.values,
        vec![
            s(&format!("pyo_{ULID}")),
            s("acc_1"),
            s("12.00"),
            s("0.25"),
            s("11.75"),
            s("USD"),
            s("ba_1"),
            s("weekly"),
            s("PYO-MNPQRSTV"),
            s(AT),
            s("3"),
        ]
    );
}

/// `requestedAmount ?? amount`, `feeAmount ?? "0.00"` and `netAmount ??
/// amount` take the fallback for undefined and null only; numbers and
/// booleans bind through `String`.
#[test]
fn a_request_falls_back_as_the_incumbent_does() {
    let minimal = planned(
        REQUESTED,
        json!({ "payoutId": "pyo_seed", "amount": 12.5, "requestedAmount": null, "netAmount": null }),
    );
    assert_eq!(
        minimal.values,
        vec![
            s("pyo_seed"),
            None,
            s("12.5"),
            s("0.00"),
            s("12.5"),
            None,
            None,
            None,
            s("pyo_seed"),
            None,
            s("3"),
        ]
    );
    let falsy = planned(
        REQUESTED,
        json!({ "payoutId": "pyo_x", "amount": "1.00", "requestedAmount": "", "feeAmount": false, "netAmount": 0, "note": 1e21 }),
    );
    assert_eq!(falsy.values[2..5], [s(""), s("false"), s("0")]);
    assert_eq!(falsy.values[7], s("1e+21"));
}

/// `deriveDisplayReferenceOrRaw` at eight characters: only a two-part typed
/// ULID with a display prefix derives; anything else keeps the id.
#[test]
fn display_references_match_the_incumbent() {
    let lower = ULID.to_lowercase();
    for (id, expected) in [
        (format!("pyo_{ULID}"), "PYO-MNPQRSTV".to_owned()),
        (format!("pyo_{lower}"), "PYO-MNPQRSTV".to_owned()),
        (format!("ord_{ULID}"), "ORD-MNPQRSTV".to_owned()),
        // `toUpperCase` maps the long s to S, so the incumbent derives too.
        (
            format!("pyo_{}\u{17f}", &ULID[..25]),
            "PYO-MNPQRSTS".to_owned(),
        ),
        (
            "pyo_seed_completed".to_owned(),
            "pyo_seed_completed".to_owned(),
        ),
        (format!("pyo_{ULID}_x"), format!("pyo_{ULID}_x")),
        (format!("xyz_{ULID}"), format!("xyz_{ULID}")),
        (format!("PYO_{ULID}"), format!("PYO_{ULID}")),
        (format!("_{ULID}"), format!("_{ULID}")),
        (
            format!("pyo_{}", &ULID[..25]),
            format!("pyo_{}", &ULID[..25]),
        ),
        (
            format!("pyo_{}I", &ULID[..25]),
            format!("pyo_{}I", &ULID[..25]),
        ),
        (
            format!("pyo_{}U", &ULID[..25]),
            format!("pyo_{}U", &ULID[..25]),
        ),
        ("pyo_".to_owned(), "pyo_".to_owned()),
        (String::new(), String::new()),
    ] {
        assert_eq!(display_reference(&id), expected, "{id}");
    }
    // Two payouts that share their last eight characters collide on the
    // unique index; this port writes the first and quarantines the second.
    assert_eq!(
        display_reference("pyo_01JFXYZ8AAAAAAAAAAMNPQRSTV"),
        display_reference(&format!("pyo_{ULID}"))
    );
}

/// A payout id that is not a string makes the incumbent's derivation throw
/// and fall back to the value itself.
#[test]
fn a_non_string_payout_id_is_its_own_reference() {
    let number = planned(REQUESTED, json!({ "payoutId": 7, "amount": "1.00" }));
    assert_eq!((&number.values[0], &number.values[8]), (&s("7"), &s("7")));
    let absent = planned(REQUESTED, json!({ "amount": "1.00" }));
    assert_eq!((&absent.values[0], &absent.values[8]), (&None, &None));
    assert_eq!(
        plan(&fact(REQUESTED, json!({ "payoutId": ["pyo_1"] }))),
        Err(Stall::ArrayBind("payoutId"))
    );
}

#[test]
fn the_updates_bind_the_incumbents_values() {
    let references = json!({
        "payoutId": "pyo_1",
        "providerTransferReference": "tr_1",
        "providerStatus": true,
        "recordedAt": AT,
        "sentAt": "2026-12-02T00:00:00Z",
    });
    assert_eq!(
        planned(PROVIDER_REFERENCES_RECORDED, references.clone()),
        Statement {
            sql: PROVIDER_REFERENCES_SQL,
            values: vec![s("pyo_1"), s("tr_1"), None, s("true"), s(AT), s("3")],
        }
    );
    assert_eq!(
        planned(IN_TRANSIT_RECORDED, references),
        Statement {
            sql: IN_TRANSIT_SQL,
            values: vec![
                s("pyo_1"),
                s("tr_1"),
                None,
                s("true"),
                s("2026-12-02T00:00:00Z"),
                s("3"),
            ],
        }
    );
    assert_eq!(
        planned(
            COMPLETED,
            json!({ "payoutId": "pyo_1", "providerStatus": "paid", "completedAt": AT }),
        ),
        Statement {
            sql: COMPLETED_SQL,
            values: vec![s("pyo_1"), s("paid"), s(AT), s("3")],
        }
    );
    assert_eq!(
        planned(
            FAILED,
            json!({
                "payoutId": "pyo_1",
                "failureReason": "bank closed",
                "providerFailureCode": "account_closed",
                "providerFailureMessage": null,
                "failedAt": AT,
            }),
        ),
        Statement {
            sql: FAILED_SQL,
            values: vec![
                s("pyo_1"),
                None,
                s("account_closed"),
                None,
                s(AT),
                s("bank closed"),
                s("3"),
            ],
        }
    );
}

#[test]
fn other_facts_are_skipped_and_unbuilt_binds_stall() {
    assert_eq!(
        plan(&fact("settlement.payout.reconciled", json!({}))),
        Ok(None)
    );
    assert_eq!(plan(&fact(COMPLETED, json!("x"))), Err(Stall::Data));
    assert_eq!(
        plan(&fact(
            REQUESTED,
            json!({ "payoutId": "pyo_1", "note": ["x"] })
        )),
        Err(Stall::ArrayBind("note"))
    );
    assert_eq!(
        plan(&fact(
            FAILED,
            json!({ "payoutId": "pyo_1", "failureReason": { "en": "x" } })
        )),
        Err(Stall::ObjectBind("failureReason"))
    );
    // A fallback is bound only when the member is absent or null.
    assert_eq!(
        plan(&fact(
            REQUESTED,
            json!({ "payoutId": "pyo_1", "amount": ["1"] })
        )),
        Err(Stall::ArrayBind("amount"))
    );
    assert!(
        plan(&fact(
            REQUESTED,
            json!({ "payoutId": "pyo_1", "amount": ["1"], "requestedAmount": "1", "netAmount": "1" })
        ))
        .is_ok()
    );
}
