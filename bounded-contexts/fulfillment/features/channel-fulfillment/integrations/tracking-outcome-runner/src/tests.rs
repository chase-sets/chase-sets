use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(version: i64, kind: &str, payload: Value) -> Fact {
    Fact {
        id: format!("evt_{version}"),
        stream: "fulfillment.channel-package-pkg_1".into(),
        version,
        position: version,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn dispatched() -> Value {
    json!({
        "packageId": "pkg_1", "batchId": "bat_1", "purchaseRecordId": "pur_1",
        "sellerAccountId": "acc_1", "occurredAt": "2026-11-30T00:00:00.000Z", "packageVersion": 2,
        "labelReference": "lbl_1",
        "members": [
            { "recordId": "rec_0", "externalOrderReference": "ord_0", "kind": "tracking", "attemptKey": "try_0" },
            { "recordId": "rec_1", "externalOrderReference": "ord_1", "kind": "tracking", "attemptKey": "try_1" },
        ],
    })
}

fn reported() -> Value {
    json!({
        "operationId": "ctw_1", "connectionId": "con_1", "sellerAccountId": "acc_other",
        "packageId": "pkg_1", "recordId": "rec_1", "externalOrderReference": "ord_1",
        "labelReference": "lbl_1", "attemptKey": "try_1", "kind": "tracking",
        "state": "applied", "occurredAt": AT,
    })
}

fn retry() -> Value {
    json!({
        "recordId": "rec_1", "labelReference": "lbl_1",
        "externalOrderReference": "ord_1", "attemptKey": "try_2",
    })
}

/// `value` with members replaced, or removed by null.
fn with(mut value: Value, changes: Value) -> Value {
    let fields = value.as_object_mut().unwrap();
    for (key, change) in changes.as_object().unwrap() {
        match change {
            Value::Null => fields.remove(key),
            change => fields.insert(key.clone(), change.clone()),
        };
    }
    value
}

/// A packed package, its dispatch and whatever follows.
fn package(dispatch: Value, after: &[(&str, Value)]) -> Vec<Fact> {
    let mut history = vec![
        fact(1, "fulfillment.channel-package.packed", json!({})),
        fact(2, DISPATCHED, dispatch),
    ];
    for (kind, payload) in after {
        history.push(fact(history.len() as i64 + 1, kind, payload.clone()));
    }
    history
}

fn recorded(history: &[Fact], report: &Value) -> Result<Option<Value>, Stop> {
    decide(history, report.as_object().unwrap()).map(|found| found.map(|outcome| outcome.payload))
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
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
    assert_eq!(LEASE, format!("projection-group:fulfillment.{PROJECTION}"));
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
    let pins = [
        (
            include_str!("../../tracking-writeback.ts"),
            "",
            "",
            0x0292_9598_4113_a131,
        ),
        (
            include_str!("../../package-events.ts"),
            "export const channelPackageStream",
            "export type ChannelPackageEventType",
            0x59b8_9249_4fab_19e7,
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
fn a_report_names_its_package_stream() {
    let row = fact(1, REPORTED, reported());
    assert_eq!(report(&row), Ok(row.payload.as_object()));
    assert_eq!(report(&fact(1, "channels.other", json!([]))), Ok(None));
    for payload in [json!([]), json!("text"), Value::Null] {
        assert_eq!(report(&fact(1, REPORTED, payload)), Err(Stop::Data));
    }
    for (id, expected) in [
        (json!({ "packageId": "pkg_1" }), Ok("pkg_1")),
        (json!({ "packageId": 5 }), Ok("5")),
        (json!({ "packageId": null }), Ok("null")),
        (json!({}), Ok("undefined")),
        (json!({ "packageId": ["pkg_1"] }), Err(Stop::PackageId)),
        (json!({ "packageId": {} }), Err(Stop::PackageId)),
    ] {
        assert_eq!(
            stream(id.as_object().unwrap()),
            expected.map(|id| format!("fulfillment.channel-package-{id}")),
        );
    }
}

#[test]
fn an_outcome_is_recorded_from_the_dispatch_and_the_report() {
    let history = package(dispatched(), &[]);
    let expected = json!({
        "packageId": "pkg_1", "batchId": "bat_1", "purchaseRecordId": "pur_1",
        "sellerAccountId": "acc_1", "occurredAt": AT, "packageVersion": 3,
        "recordId": "rec_1", "externalOrderReference": "ord_1", "labelReference": "lbl_1",
        "attemptKey": "try_1", "kind": "tracking", "state": "applied", "operationId": "ctw_1",
    });
    let report = reported();
    let outcome = decide(&history, report.as_object().unwrap())
        .unwrap()
        .unwrap();
    assert_eq!(outcome.dispatch, "evt_2");
    assert_eq!(outcome.payload, expected);
    // A report without a kind is of tracking, and only a reason that says
    // something is kept.
    for (change, kept) in [
        (json!({ "kind": null }), json!({})),
        (json!({ "reason": "" }), json!({})),
        (json!({ "reason": 0 }), json!({})),
        (
            json!({ "reason": "refused" }),
            json!({ "reason": "refused" }),
        ),
        (json!({ "state": null }), json!({ "state": null })),
    ] {
        assert_eq!(
            recorded(&history, &with(reported(), change)),
            Ok(Some(with(expected.clone(), kept))),
        );
    }
    let mut null_kind = reported();
    null_kind["kind"] = Value::Null;
    assert_eq!(recorded(&history, &null_kind), Ok(Some(expected)));
}

#[test]
fn an_operation_is_recorded_once() {
    let once = |id: Value| {
        package(
            dispatched(),
            &[(RECORDED, with(json!({}), json!({ "operationId": id })))],
        )
    };
    assert_eq!(recorded(&once(json!("ctw_1")), &reported()), Ok(None));
    assert!(
        recorded(&once(json!("ctw_2")), &reported())
            .unwrap()
            .is_some()
    );
    // Two absent operation ids are equal, and two equal objects are not.
    let unnamed = with(reported(), json!({ "operationId": null }));
    assert_eq!(recorded(&once(Value::Null), &unnamed), Ok(None));
    let object = with(reported(), json!({ "operationId": {} }));
    assert!(recorded(&once(json!({})), &object).unwrap().is_some());
    // What is recorded is found before the dispatch is looked for.
    let undispatched = [fact(1, RECORDED, json!({ "operationId": "ctw_1" }))];
    assert_eq!(recorded(&undispatched, &reported()), Ok(None));
}

#[test]
fn a_report_waits_for_the_dispatch_it_answers() {
    assert_eq!(recorded(&[], &reported()), Err(Stop::Waiting));
    let packed = [fact(1, "fulfillment.channel-package.packed", json!({}))];
    assert_eq!(recorded(&packed, &reported()), Err(Stop::Waiting));
    let history = package(dispatched(), &[]);
    for change in [
        json!({ "recordId": "rec_9" }),
        json!({ "kind": "shipped-no-tracking" }),
        json!({ "attemptKey": "try_9" }),
        json!({ "externalOrderReference": "ord_9" }),
        json!({ "labelReference": "lbl_9" }),
        json!({ "labelReference": null }),
    ] {
        let report = with(reported(), change);
        assert_eq!(recorded(&history, &report), Err(Stop::Waiting), "{report}");
    }
    // The latest dispatch is the one that counts.
    let later = with(
        dispatched(),
        json!({ "labelReference": "lbl_2", "batchId": "bat_2" }),
    );
    let twice = package(dispatched(), &[(DISPATCHED, later)]);
    assert_eq!(recorded(&twice, &reported()), Err(Stop::Waiting));
    let answer = with(reported(), json!({ "labelReference": "lbl_2" }));
    let payload = recorded(&twice, &answer).unwrap().unwrap();
    assert_eq!(
        (&payload["batchId"], &payload["packageVersion"]),
        (&json!("bat_2"), &json!(4))
    );
}

#[test]
fn a_retry_excuses_only_the_attempt() {
    let second = || with(reported(), json!({ "attemptKey": "try_2" }));
    let history = package(dispatched(), &[(RETRIED, retry())]);
    assert_eq!(
        recorded(&history, &second()).unwrap().unwrap()["attemptKey"],
        "try_2"
    );
    // The first attempt still answers the dispatch itself.
    assert!(recorded(&history, &reported()).unwrap().is_some());
    for key in [
        "recordId",
        "labelReference",
        "externalOrderReference",
        "attemptKey",
    ] {
        let other = with(retry(), json!({ key: "other" }));
        let history = package(dispatched(), &[(RETRIED, other)]);
        assert_eq!(recorded(&history, &second()), Err(Stop::Waiting), "{key}");
    }
    let kind = with(second(), json!({ "kind": "shipped-no-tracking" }));
    assert_eq!(recorded(&history, &kind), Err(Stop::Waiting));
}

#[test]
fn orders_that_cannot_be_searched_quarantine() {
    let of = |members: Value| package(with(dispatched(), json!({ "members": members })), &[]);
    for members in [json!("text"), json!({}), json!(5)] {
        assert_eq!(recorded(&of(members), &reported()), Err(Stop::Poison));
    }
    let mut null = dispatched();
    null["members"] = Value::Null;
    assert_eq!(
        recorded(&package(null, &[]), &reported()),
        Err(Stop::Poison)
    );
    let ours = dispatched()["members"][1].clone();
    // A null entry throws only when it is reached.
    assert_eq!(
        recorded(&of(json!([null, ours])), &reported()),
        Err(Stop::Poison)
    );
    assert!(
        recorded(&of(json!([ours, null])), &reported())
            .unwrap()
            .is_some()
    );
    // Text has no record id, so only a report without one finds it.
    assert!(
        recorded(&of(json!(["text", ours])), &reported())
            .unwrap()
            .is_some()
    );
    let unnamed = with(reported(), json!({ "recordId": null }));
    assert_eq!(
        recorded(&of(json!(["text", ours])), &unnamed),
        Err(Stop::Waiting)
    );
}
