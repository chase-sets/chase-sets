use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const RECORDED: &str = "2026-12-01T00:00:01.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const PROJECTION_TS: &str = include_str!("../../support-source-projection.ts");
const POLICY_TS: &str = include_str!("../../../../domain/support-return-label-policy.ts");
const WORK_TS: &str = include_str!("../../../../read-model/support-return-label-work.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "support.support-request-sup_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: RECORDED.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// The statement of a fact that queues nothing.
fn written(kind: &str, data: Value) -> Result<(&'static str, Vec<Option<String>>), Stop> {
    let planned = plan(&fact(kind, data))?.unwrap();
    assert_eq!(planned.work, None);
    let Statement { sql, values } = planned.write.unwrap();
    Ok((sql, values))
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1);
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let runner = named(&contract, "runners");
    assert_eq!(runner["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(runner["handlerKind"], json!("projection"));
    assert_eq!(runner["sourceContextName"], json!(REPLAY.source));
    assert_eq!(runner["targetContextName"], json!(REPLAY.target));
    assert_eq!(runner["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(runner["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(runner["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        runner["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(runner[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(runner["inlineApply"], json!(false));
    assert_eq!(runner["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:{}.{}", REPLAY.target, REPLAY.projection)
    );
    let group = named(&context, "projectionGroups");
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert!(group.get("handlerKind").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscription = named(&context, "eventSubscriptions");
    assert_eq!(subscription["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscription["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(subscription["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscription["filterToEventTypes"], json!(true));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a
/// rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            INDEX,
            "        \"platform-operations.fulfillment-support-return-source-projection\": () =>",
            "      },\n",
            0xd53a_0346_e664_96b1,
        ),
        (
            PROJECTION_TS,
            "function eventContext(",
            "\n  };\n}\n",
            0x20f1_16ee_7db4_39d3,
        ),
        (
            POLICY_TS,
            "function typedSuffix(",
            "\n}\n",
            0x6774_9e2b_111c_2a9a,
        ),
        (
            POLICY_TS,
            "export function returnLabelRemedyIdForSupportRequest(",
            "\n}\n",
            0x3c6f_99cd_3208_56d4,
        ),
        (
            WORK_TS,
            "export async function queueSupportReturnLabelWork(",
            "\n}\n",
            0xffe9_7d42_f633_af6e,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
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
fn every_statement_is_the_incumbent_text() {
    for (source, statements) in [
        (
            PROJECTION_TS,
            &[OPENED_SQL, LINES_SQL, REMEDY_SQL, RETURN_SQL][..],
        ),
        (WORK_TS, &[QUEUE_SQL]),
    ] {
        let source = source.replace('\r', "");
        for sql in statements {
            assert_eq!(source.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
        }
    }
}

#[test]
fn a_case_and_its_remedy_bind_their_members() {
    let data = json!({
        "supportRequestId": " sup_1 ", "orderId": "ord_1", "openedAt": "at-1",
        "remedyId": "rmd_9", "returnDirective": "return-to-platform", "occurredAt": 7,
    });
    assert_eq!(
        written(OPENED, data.clone()),
        Ok((OPENED_SQL, vec![s(" sup_1 "), s("ord_1"), s("at-1")]))
    );
    assert_eq!(
        written(REMEDY, data),
        Ok((
            REMEDY_SQL,
            vec![s("rmd_9"), s(" sup_1 "), s("return-to-platform"), s("7")]
        ))
    );
    // Missing members bind NULL, which PostgreSQL refuses.
    assert_eq!(
        written(OPENED, json!({})),
        Ok((OPENED_SQL, vec![None, None, None]))
    );
    let refused = written(REMEDY, json!({ "remedyId": {} }));
    assert_eq!(refused, Err(Stop::Coercion));
}

#[test]
fn affected_lines_are_trimmed_and_stamped_with_the_record_time() {
    let of = |lines: Value| {
        written(
            LINES,
            json!({ "supportRequestId": "sup_1", "affectedLineItems": lines }),
        )
    };
    let bound = |lines: &str| Ok((LINES_SQL, vec![s("sup_1"), s(lines), s(RECORDED)]));
    assert_eq!(of(json!([])), bound("[]"));
    assert_eq!(
        of(
            json!([{ "lineId": " a\u{feff}" }, { "lineId": "\"b\"", "quantity": 2 }, { "lineId": "" }])
        ),
        bound("[\"a\",\"\\\"b\\\"\",\"\"]")
    );
    for refused in [
        json!(null),
        json!("a"),
        json!({ "0": { "lineId": "a" } }),
        json!([null]),
        json!(["a"]),
        json!([{}]),
        json!([{ "lineId": 5 }]),
        json!([{ "lineId": null }]),
    ] {
        assert_eq!(of(refused), Err(Stop::Poison));
    }
    let missing = written(LINES, json!({ "supportRequestId": "sup_1" }));
    assert_eq!(missing, Err(Stop::Poison));
}

#[test]
fn a_return_for_refund_writes_its_remedy_and_queues_a_label() {
    let resolved = |request: Value, resolution: Value| {
        plan(&fact(
            RESOLVED,
            json!({ "supportRequestId": request, "flowType": "return-request", "resolution": resolution }),
        ))
    };
    let returned = json!({ "resolutionType": "return-for-refund", "resolvedAt": AT });
    for (request, remedy) in [
        ("sup_1", "rmd_1"),
        (" sup_sup_1 ", "rmd_sup_1"),
        ("case", "rmd_case"),
        // The suffix is not trimmed again.
        ("sup_ 1", "rmd_ 1"),
    ] {
        let planned = resolved(json!(request), returned.clone()).unwrap().unwrap();
        assert_eq!(
            planned.write,
            Some(Statement {
                sql: RETURN_SQL,
                values: vec![s(remedy), s(request), s(AT)],
            })
        );
        assert_eq!(
            planned.work.unwrap().statement(&json!({ "tenantId": "t" })),
            Statement {
                sql: QUEUE_SQL,
                values: vec![
                    s(request),
                    s("issue"),
                    s("return-request"),
                    s(AT),
                    s("{\"tenantId\":\"t\"}"),
                ],
            }
        );
    }
    for refused in [json!("sup_"), json!("  "), json!(null), json!(5)] {
        assert_eq!(resolved(refused, returned.clone()), Err(Stop::Poison));
    }
    // Any other resolution returns nothing, whatever its other members are.
    for other in [
        json!({ "resolutionType": "full-refund" }),
        json!({ "resolutionType": " return-for-refund" }),
        json!({ "resolutionType": ["return-for-refund"] }),
        json!({}),
        json!("return-for-refund"),
        json!(5),
        json!([]),
    ] {
        assert_eq!(resolved(json!(null), other), Ok(None));
    }
    assert_eq!(resolved(json!("sup_1"), json!(null)), Err(Stop::Poison));
    assert_eq!(plan(&fact(RESOLVED, json!({}))), Err(Stop::Poison));
}

#[test]
fn a_cancelled_case_queues_a_void() {
    let planned = plan(&fact(CANCELLED, json!({ "supportRequestId": "sup_1" })))
        .unwrap()
        .unwrap();
    assert_eq!(planned.write, None);
    assert_eq!(
        planned.work.unwrap().statement(&json!({})).values,
        [s("sup_1"), s("void"), None, None, s("{}")]
    );
}

#[test]
fn another_type_passes_by_and_a_payload_that_is_no_object_stalls() {
    for kind in [
        "support.support-request.closed",
        "support.support-request.resolved.v2",
    ] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}
