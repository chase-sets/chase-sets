use super::*;
use serde_json::json;

/// The incumbent handler file, pinned whole so a change to any bind fails here
/// until it is mirrored.
const LENGTH: usize = 6414;
const FNV: u64 = 0xcd0c_5e09_9e50_33fb;

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn source() -> String {
    include_str!("../../protection-coverage-projection.ts").replace("\r\n", "\n")
}

#[test]
fn the_incumbent_is_pinned_whole() {
    let text = source();
    assert_eq!(
        (text.len(), fnv(&text)),
        (LENGTH, FNV),
        "the protection coverage handlers changed: revisit the port"
    );
}

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "settlement.protection-pool-USD".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn writes(kind: &str, payload: Value) -> Vec<Statement> {
    match plan(&fact(kind, payload)) {
        Ok(Some(Plan::Writes(statements))) => statements,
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

/// Settlement declares a truncating group over the three coverage tables at
/// the default revision, built from the coverage runtime's own handler set
/// with the context's default prefix.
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
    let runtime = include_str!("../../../api/protection-coverage-runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "settlement-protection-coverage-projection",
        handlers: buildProtectionCoverageProjectionHandlers(deps.db),
      }),"#
    ));
}

/// The statements are the incumbent's text, in its source order, so an edit
/// there fails here.
#[test]
fn the_statements_are_the_incumbents() {
    let source = source();
    let mut at = 0;
    for sql in [
        RESERVED_SQL,
        SETTLED_SQL,
        REJECTED_SQL,
        RECOVERY_SQL,
        RECOVERY_TOTALS_SQL,
        TERMINATION_SQL,
    ] {
        let found = source[at..].find(&format!("`{sql}`,")).expect(sql);
        // Past the closing backtick and comma.
        at += found + sql.len() + 3;
    }
    assert!(!source[at..].contains("INSERT") && !source[at..].contains("UPDATE"));
}

#[test]
fn a_reservation_binds_the_incumbents_values() {
    assert_eq!(
        writes(
            RESERVED,
            json!({
                "coverageId": "cov_1",
                "remedyId": "rem_1",
                "supportRequestId": "sup_1",
                "currencyCode": "USD",
                "reservedAmount": 12.5,
                "policyVersion": "v1",
                "occurredAt": AT,
            }),
        ),
        vec![Statement {
            sql: RESERVED_SQL,
            values: vec![
                s("cov_1"),
                s("rem_1"),
                s("sup_1"),
                s("USD"),
                s("12.5"),
                s("v1"),
                s(AT),
                s("3"),
            ],
        }]
    );
}

/// `data.allocation.platformFundedAmount` throws only when the allocation is
/// undefined or null; any other non-object reads undefined.
#[test]
fn a_settlement_reads_its_allocation_as_the_incumbent_does() {
    let base = |allocation: Value| json!({ "coverageId": "cov_1", "refundId": "ref_1", "occurredAt": AT, "allocation": allocation });
    assert_eq!(
        writes(SETTLED, base(json!({ "platformFundedAmount": "4.00" }))),
        vec![Statement {
            sql: SETTLED_SQL,
            values: vec![s("cov_1"), s("4.00"), s("ref_1"), s(AT), s("3")],
        }]
    );
    for other in [json!("x"), json!(7), json!(true), json!([1]), json!({})] {
        assert_eq!(writes(SETTLED, base(other))[0].values[1], None);
    }
    assert_eq!(
        plan(&fact(SETTLED, base(Value::Null))),
        Ok(Some(Plan::Throws))
    );
    assert_eq!(
        plan(&fact(SETTLED, json!({ "coverageId": ["x"] }))),
        Ok(Some(Plan::Throws))
    );
    assert_eq!(
        plan(&fact(
            SETTLED,
            base(json!({ "platformFundedAmount": ["1"] }))
        )),
        Err(Stall::ArrayBind("allocation.platformFundedAmount"))
    );
}

#[test]
fn terminations_bind_their_status() {
    for (kind, status) in [(RELEASED, "released"), (EXPIRED, "expired")] {
        assert_eq!(
            writes(
                kind,
                json!({ "coverageId": "cov_1", "releasedAmount": "3.00", "reasonCode": null, "occurredAt": AT }),
            ),
            vec![Statement {
                sql: TERMINATION_SQL,
                values: vec![s("cov_1"), s(status), s("3.00"), None, s(AT), s("3")],
            }]
        );
    }
}

#[test]
fn a_rejection_binds_no_version() {
    assert_eq!(
        writes(
            REJECTED,
            json!({
                "coverageId": "cov_1",
                "remedyId": "rem_1",
                "supportRequestId": "sup_1",
                "requestedAmount": "9.00",
                "currencyCode": "USD",
                "reasonCode": "insufficient-reserve",
                "idempotencyKey": "idem_1",
                "occurredAt": AT,
            }),
        )[0]
        .values,
        vec![
            s("cov_1"),
            s("rem_1"),
            s("sup_1"),
            s("9.00"),
            s("USD"),
            s("insufficient-reserve"),
            s("idem_1"),
            s(AT),
        ]
    );
}

#[test]
fn a_recovery_inserts_then_adds_its_totals() {
    let statements = writes(
        RECOVERY_POSTED,
        json!({
            "recoveryId": "rcv_1",
            "coverageId": "cov_1",
            "remedyId": "rem_1",
            "recoveredItemId": "itm_1",
            "returnShipmentId": "shp_1",
            "recoveryType": "resale",
            "grossAmount": "10.00",
            "costAmount": 1,
            "netAmount": "9.00",
            "currencyCode": "USD",
            "policyVersion": "v1",
            "evidenceReferences": [{ "kind": "photo", "id": "p_1" }],
            "causationId": null,
            "occurredAt": AT,
        }),
    );
    assert_eq!(statements.len(), 2);
    assert_eq!(statements[0].sql, RECOVERY_SQL);
    // The evidence column is jsonb, so only the parsed value matters.
    let evidence_text = statements[0].values[11].as_deref().expect("evidence");
    assert_eq!(
        serde_json::from_str::<Value>(evidence_text).expect("json"),
        json!([{ "kind": "photo", "id": "p_1" }])
    );
    assert_eq!(statements[0].values[12], None);
    assert_eq!(statements[0].values[6..9], [s("10.00"), s("1"), s("9.00")]);
    assert_eq!(
        statements[1],
        Statement {
            sql: RECOVERY_TOTALS_SQL,
            values: vec![s("cov_1"), s("10.00"), s("1"), s("9.00"), s(AT), s("3")],
        }
    );
    // `JSON.stringify(undefined)` binds NULL; `JSON.stringify(null)` is "null".
    let evidence = |payload: Value| writes(RECOVERY_POSTED, payload)[0].values[11].clone();
    assert_eq!(evidence(json!({})), None);
    assert_eq!(evidence(json!({ "evidenceReferences": null })), s("null"));
    assert_eq!(evidence(json!({ "evidenceReferences": "x" })), s(r#""x""#));
}

#[test]
fn other_facts_are_skipped_and_unbuilt_binds_stall() {
    assert_eq!(
        plan(&fact(
            "settlement.protection-coverage.reserved.v2",
            json!({})
        )),
        Ok(None)
    );
    assert_eq!(plan(&fact(RESERVED, json!("x"))), Err(Stall::Data));
    assert_eq!(
        plan(&fact(RESERVED, json!({ "coverageId": ["x"] }))),
        Err(Stall::ArrayBind("coverageId"))
    );
    assert_eq!(
        plan(&fact(REJECTED, json!({ "reasonCode": { "en": "x" } }))),
        Err(Stall::ObjectBind("reasonCode"))
    );
}
