use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const OCCURRED: &str = "2026-11-30T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.recovered-item-rci_1".into(),
        version: 3,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: OCCURRED.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Plan {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

fn some(values: &[Option<&str>]) -> Vec<Option<String>> {
    values.iter().map(|v| v.map(str::to_owned)).collect()
}

fn created() -> Value {
    json!({
        "recoveredItemId": "rci_1",
        "returnShipmentId": "rsh_1",
        "remedyId": "rem_1",
        "custodyLocationId": "loc_1",
        "custodyIdentifier": "BIN-7",
        "evidenceReferences": ["ev_1", 2, "ev_3"],
        "observedItemReference": "itm_1",
        "hasDiscrepancy": false,
        "receivedAt": "2026-11-29T00:00:00.000Z",
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:inventory.{PROJECTION}")
    );
    assert_eq!(REPLAY.subscription, format!("inventory.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Inventory's worker graph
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
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(13));
}

#[test]
fn the_group_declares_a_truncating_reset() {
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
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    // Inventory's linked resets cover other groups only.
    let index = include_str!("../../../../../index.ts");
    assert!(!index.contains(&format!("\"{PROJECTION}\":")));
}

/// The statements are the incumbent's text, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../projection.ts");
    for sql in [
        AUDIT,
        CREATE,
        IDENTIFY,
        INSPECT,
        REVIEW_REQUIRED,
        REVIEW_COMPLETED,
        AUTHORITY,
        DECIDE,
        DISPOSITION_STATUS,
        VALUE,
        CORRECT,
        MERGE,
    ] {
        assert!(source.contains(&format!("`{sql}`")), "{sql}");
    }
    assert!(source.contains(&format!(
        "event.streamId.replace(\"{STREAM_ID_PREFIX}\", \"\")"
    )));
    assert!(source.contains("event.audit.performedByUserId,"));
}

#[test]
fn a_creation_binds_its_status_and_audit() {
    let p = planned(CREATED_V1, created());
    assert_eq!(p.sql, CREATE);
    assert_eq!(
        p.values,
        some(&[
            Some("rci_1"),
            Some("rsh_1"),
            Some("rem_1"),
            Some("loc_1"),
            Some("BIN-7"),
            Some(r#"["ev_1",2,"ev_3"]"#),
            Some("quarantined"),
            Some("2026-11-29T00:00:00.000Z"),
            Some(AT),
            Some("3"),
        ])
    );
    let payload = js::stringify(&created());
    assert_eq!(
        p.audit,
        some(&[
            Some("evt_1"),
            Some("rci_1"),
            Some(CREATED_V1),
            Some(r#"["ev_1","ev_3"]"#),
            Some(&payload),
            Some(OCCURRED),
            Some("3"),
        ])
    );
}

/// `observedItemReference === null || hasDiscrepancy`: only an explicit null
/// or a truthy discrepancy awaits identification.
#[test]
fn a_creation_awaits_identification_on_a_null_reference_or_a_discrepancy() {
    for (reference, discrepancy, status) in [
        (Some(json!(null)), json!(false), "awaiting-identification"),
        (None, json!(false), "quarantined"),
        (Some(json!("itm_1")), json!(true), "awaiting-identification"),
        (Some(json!("itm_1")), json!(1), "awaiting-identification"),
        (Some(json!("itm_1")), json!(""), "quarantined"),
        (Some(json!("")), json!(null), "quarantined"),
    ] {
        let mut data = created();
        match &reference {
            Some(r) => data["observedItemReference"] = r.clone(),
            None => {
                data.as_object_mut()
                    .unwrap()
                    .remove("observedItemReference");
            }
        }
        data["hasDiscrepancy"] = discrepancy.clone();
        assert_eq!(
            planned(CREATED_V1, data).values[6].as_deref(),
            Some(status),
            "{reference:?} {discrepancy}"
        );
    }
    // Absent references bind NULL; the payload's own evidence stays JSON text.
    let mut data = created();
    data.as_object_mut().unwrap().remove("evidenceReferences");
    let p = planned(CREATED_V1, data);
    assert_eq!(p.values[5], None);
    assert_eq!(p.audit[3].as_deref(), Some("[]"));
}

#[test]
fn stream_handlers_take_the_item_from_the_stream_id() {
    let cases = [
        (
            IDENTIFIED_V1,
            IDENTIFY,
            json!({"catalogItemId": "cat_1", "productId": "prd_1", "selectedOptions": [{"a": 1}]}),
            some(&[
                Some("rci_1"),
                Some("cat_1"),
                Some("prd_1"),
                Some(r#"[{"a":1}]"#),
                Some(AT),
                Some("3"),
            ]),
        ),
        (
            INSPECTED_V1,
            INSPECT,
            json!({"conditionGrade": "nm"}),
            some(&[Some("rci_1"), Some("nm"), Some(AT), Some("3")]),
        ),
        (
            REVIEW_REQUIRED_V1,
            REVIEW_REQUIRED,
            json!({}),
            some(&[Some("rci_1"), Some(AT), Some("3")]),
        ),
        (
            REVIEW_COMPLETED_V1,
            REVIEW_COMPLETED,
            json!({"outcome": "authentic"}),
            some(&[Some("rci_1"), Some("authentic"), Some(AT), Some("3")]),
        ),
        (
            AUTHORITY_V1,
            AUTHORITY,
            json!({"authorityKind": "seller"}),
            some(&[
                Some("rci_1"),
                Some(r#"{"authorityKind":"seller"}"#),
                Some(AT),
                Some("3"),
            ]),
        ),
        (
            DECIDED_V1,
            DECIDE,
            json!({"disposition": "restock", "targetAccountId": null}),
            some(&[
                Some("rci_1"),
                Some("restock"),
                None,
                None,
                Some(AT),
                Some("3"),
            ]),
        ),
        (
            CORRECTED_V1,
            CORRECT,
            json!({"correctedReturnShipmentId": "rsh_2"}),
            some(&[Some("rci_1"), Some("rsh_2"), Some(AT), Some("3")]),
        ),
        (
            MERGED_V1,
            MERGE,
            json!({"canonicalRecoveredItemId": "rci_0"}),
            some(&[Some("rci_1"), Some("rci_0"), Some(AT), Some("3")]),
        ),
    ];
    for (kind, sql, data, expected) in cases {
        let p = planned(kind, data);
        assert_eq!(p.sql, sql, "{kind}");
        assert_eq!(p.values, expected, "{kind}");
        assert_eq!(p.audit[1].as_deref(), Some("rci_1"), "{kind}");
        assert_eq!(p.audit[2].as_deref(), Some(kind));
    }
    // `String.prototype.replace` removes the first occurrence anywhere.
    let mut f = fact(MERGED_V1, json!({}));
    f.stream = "inventory.x-inventory.recovered-item-rci_9".into();
    assert_eq!(
        plan(&f).unwrap().unwrap().values[0].as_deref(),
        Some("inventory.x-rci_9")
    );
    f.stream = "inventory.other-rci_9".into();
    assert_eq!(
        plan(&f).unwrap().unwrap().values[0].as_deref(),
        Some("inventory.other-rci_9")
    );
}

#[test]
fn disposition_statuses_and_values_take_the_item_from_the_payload() {
    for (kind, status) in [
        (SELLABLE_V1, "sellable"),
        (TRANSFERRED_V1, "transferred"),
        (DISPOSED_V1, "disposed"),
    ] {
        let p = planned(
            kind,
            json!({"recoveredItemId": "rci_2", "occurredAt": "2026-12-02T00:00:00.000Z"}),
        );
        assert_eq!(p.sql, DISPOSITION_STATUS);
        assert_eq!(
            p.values,
            some(&[
                Some("rci_2"),
                Some(status),
                Some("2026-12-02T00:00:00.000Z"),
                Some("3")
            ])
        );
        assert_eq!(p.audit[1].as_deref(), Some("rci_2"));
    }
    let p = planned(
        VALUE_V1,
        json!({
            "recoveryId": "rcv_1", "recoveredItemId": "rci_2", "remedyId": "rem_1",
            "recoveryType": "resale", "grossAmount": "10.00", "costAmount": 1.5,
            "currencyCode": "USD", "policyVersion": 2, "evidenceReferences": ["ev_1"],
            "recordedAt": "2026-12-03T00:00:00.000Z",
        }),
    );
    assert_eq!(p.sql, VALUE);
    assert_eq!(
        p.values,
        some(&[
            Some("rcv_1"),
            Some("rci_2"),
            Some("rem_1"),
            Some("resale"),
            Some("10.00"),
            Some("1.5"),
            Some("USD"),
            Some("2"),
            Some(r#"["ev_1"]"#),
            Some("2026-12-03T00:00:00.000Z"),
        ])
    );
    assert_eq!(p.audit[1].as_deref(), Some("rci_2"));
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    let mut data = created();
    data["remedyId"] = json!(["rem_1"]);
    assert_eq!(
        plan(&fact(CREATED_V1, data)),
        Err(Refusal::ArrayBind("remedyId"))
    );
    assert_eq!(
        plan(&fact(INSPECTED_V1, json!({"conditionGrade": {"g": 1}}))),
        Err(Refusal::ObjectBind("conditionGrade"))
    );
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!([]))), Err(Refusal::Data));
    }
    assert_eq!(
        plan(&fact("inventory.recovered-item.created.v2", json!([]))),
        Ok(None)
    );
}
