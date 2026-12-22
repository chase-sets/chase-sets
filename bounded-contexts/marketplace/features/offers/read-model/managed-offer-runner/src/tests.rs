use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.offer-work-1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Statement {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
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
    assert_eq!(groups[0]["projectionRevision"], json!(REPLAY.revision));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../../../support/runtime-support/services.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "marketplace-managed-offer-projection",
        handlers: buildManagedOfferProjectionHandlers(db),
      }),"#
    ));
}

/// Every statement with its binds is the incumbent text this crate ports, in
/// its order, so a change to any of them fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../managed-projection.ts");
    let pinned = [
        (
            WORK_SQL,
            r#"      [
        event.data.workId,
        event.data.catalogItemId,
        event.data.productId,
        event.data.status,
        event.data.availableAt,
        event.streamVersion,
        event.data.kind ?? "reaction",
      ],"#,
        ),
        (
            AUDIT_SQL,
            r#"        [
          event.data.offerId,
          event.data.policyId,
          event.data.status,
          event.data.reason,
          JSON.stringify(event.data.evidence),
          event.streamVersion,
        ],"#,
        ),
    ];
    let mut from = 0;
    for (sql, binds) in pinned {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = incumbent[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    assert_eq!(incumbent.matches(".query(").count(), 2);
    assert!(
        incumbent.contains(r#"  const work: ProjectorHandlerMap[string] = async (event) => {"#)
    );
    assert!(incumbent.contains(
        r#"    "marketplace.offer.work-requested": work,
    "marketplace.offer.work-claimed": work,
    "marketplace.offer.work-progressed": work,
    "marketplace.offer.managed-evaluated": async (event) => {
"#
    ));
    assert_eq!(incumbent.matches("async (event) => {").count(), 2);
}

fn work() -> Value {
    json!({
        "workId": "work_1",
        "catalogItemId": "cat_1",
        "productId": "cat_1::d1:o1",
        "afterOfferId": "",
        "status": "pending",
        "availableAt": AT,
        "kind": "recovery",
        "page": null,
    })
}

#[test]
fn every_work_fact_binds_the_work() {
    for kind in [
        "marketplace.offer.work-requested",
        "marketplace.offer.work-claimed",
        "marketplace.offer.work-progressed",
    ] {
        assert_eq!(
            planned(kind, work()),
            Statement {
                sql: WORK_SQL,
                values: vec![
                    s("work_1"),
                    s("cat_1"),
                    s("cat_1::d1:o1"),
                    s("pending"),
                    s(AT),
                    s("4"),
                    s("recovery"),
                ],
            },
            "{kind}"
        );
    }
}

/// `??` falls through on a missing or null kind only.
#[test]
fn a_kind_defaults_to_reaction() {
    for (kind, bound) in [
        (None, "reaction"),
        (Some(Value::Null), "reaction"),
        (Some(json!("")), ""),
        (Some(json!(false)), "false"),
    ] {
        let mut payload = work();
        payload.as_object_mut().unwrap().remove("kind");
        if let Some(kind) = kind {
            payload["kind"] = kind;
        }
        let values = planned("marketplace.offer.work-requested", payload).values;
        assert_eq!(values[6], s(bound));
    }
}

/// Evidence is `JSON.stringify`'s text: a JSON null is kept as one, and only
/// missing evidence binds NULL.
#[test]
fn an_evaluation_binds_its_evidence_as_json() {
    let evaluation = |evidence: Option<Value>| {
        let mut payload = json!({
            "offerId": "ofr_1",
            "policyId": "pol_1",
            "status": "held",
            "reason": "reference-unavailable",
        });
        if let Some(evidence) = evidence {
            payload["evidence"] = evidence;
        }
        planned("marketplace.offer.managed-evaluated", payload)
    };
    for (evidence, bound) in [
        (Some(json!({"amount": "4.00"})), s(r#"{"amount":"4.00"}"#)),
        (Some(json!([1.5, "two"])), s(r#"[1.5,"two"]"#)),
        (Some(json!("text")), s(r#""text""#)),
        (Some(Value::Null), s("null")),
        (None, None),
    ] {
        assert_eq!(
            evaluation(evidence),
            Statement {
                sql: AUDIT_SQL,
                values: vec![
                    s("ofr_1"),
                    s("pol_1"),
                    s("held"),
                    s("reference-unavailable"),
                    bound,
                    s("4"),
                ],
            }
        );
    }
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        let statement = planned(kind, json!({}));
        let highest = (1..=99)
            .rev()
            .find(|n| statement.sql.contains(&format!("${n}")))
            .unwrap();
        assert_eq!(statement.values.len(), highest, "{kind}");
    }
}

#[test]
fn other_types_are_passed_over() {
    for kind in ["marketplace.offer.submitted", "marketplace.unhandled"] {
        assert_eq!(plan(&fact(kind, json!(3))), Ok(None));
    }
}

/// A payload that is not an object, and array or object binds, stall.
#[test]
fn unported_shapes_stop() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
    for (kind, member) in [
        ("marketplace.offer.work-requested", "workId"),
        ("marketplace.offer.work-claimed", "status"),
        ("marketplace.offer.work-progressed", "kind"),
        ("marketplace.offer.managed-evaluated", "reason"),
    ] {
        for value in [json!([]), json!({"a": 1})] {
            let mut payload = json!({});
            payload[member] = value;
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Coercion(member)));
        }
    }
}
