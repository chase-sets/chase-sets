use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "settlement.payout-readiness-acc_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn write(payload: Value) -> Statement {
    match plan(&fact(RECORDED, payload)) {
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
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Settlement declares a truncating group over the one table, with no
/// revision of its own; the subscription is the module's own handler set.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        !context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["projectionName"] == json!(PROJECTION))
    );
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
        projectionName: "settlement-payout-readiness-projection",
        handlers: buildPayoutReadinessProjectionHandlers(deps.db),
      }),"#
    ));
}

/// The statement is the incumbent's text, with its binds in order.
#[test]
fn the_statement_is_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(
        incumbent.matches(&format!("`{RECORDED_SQL}`")).count(),
        1
    );
    assert_eq!(incumbent.matches(".query(").count(), 1);
    let mut binds = vec![
        "data.accountId,".to_owned(),
        "data.status,".to_owned(),
        "JSON.stringify(Array.isArray(data.missingRequirements) ? data.missingRequirements : []),"
            .to_owned(),
        "JSON.stringify(Array.isArray(data.advisoryRequirements) ? data.advisoryRequirements : []),"
            .to_owned(),
        "data.disabledReason ?? null,".to_owned(),
        "data.requirementsDeadline ?? null,".to_owned(),
        "data.providerReference,".to_owned(),
        "data.contactEmail,".to_owned(),
    ];
    binds.extend(
        DEFAULTED
            .iter()
            .map(|(name, fallback)| format!(r#"data.{name} ?? "{fallback}","#)),
    );
    binds.push("data.payoutDestinationFingerprint,".into());
    binds.push("data.payoutDestinationChangedAt,".into());
    binds.extend(POSTURE.iter().map(|name| format!(r#"data.{name} ?? "unknown","#)));
    binds.push("data.recordedAt,".into());
    binds.push("event.streamVersion,".into());
    let block = format!(
        "[\n          {}\n        ],",
        binds.join("\n          ")
    );
    assert_eq!(incumbent.matches(&block).count(), 1, "{block}");
}

#[test]
fn a_record_binds_every_column() {
    assert_eq!(
        write(json!({
            "accountId": "acc_1",
            "status": "ready",
            "missingRequirements": ["tax", {"code": "id", "n": 1e21}],
            "advisoryRequirements": [],
            "disabledReason": "requirements.past_due",
            "requirementsDeadline": "2026-12-05T00:00:00Z",
            "providerReference": "acct_1",
            "contactEmail": "s@example.com",
            "onboardingStatus": "complete",
            "transferCapabilityStatus": "active",
            "payoutCapabilityStatus": "active",
            "payoutDestinationStatus": "verified",
            "payoutDestinationFingerprint": "fp_1",
            "payoutDestinationChangedAt": "2026-12-01T00:00:00Z",
            "payoutAccountDashboard": "express",
            "lossesCollector": "application",
            "feesCollector": "stripe",
            "requirementsCollector": "application",
            "recordedAt": AT,
        })),
        Statement {
            sql: RECORDED_SQL,
            values: vec![
                s("acc_1"),
                s("ready"),
                s(r#"["tax",{"code":"id","n":1e+21}]"#),
                s("[]"),
                s("requirements.past_due"),
                s("2026-12-05T00:00:00Z"),
                s("acct_1"),
                s("s@example.com"),
                s("complete"),
                s("active"),
                s("active"),
                s("verified"),
                s("fp_1"),
                s("2026-12-01T00:00:00Z"),
                s("express"),
                s("application"),
                s("stripe"),
                s("application"),
                s(AT),
                s("4"),
            ],
        }
    );
}

/// Absent and null members take the incumbent's defaults; a falsy value is
/// kept, as `??` keeps it; lists that are not arrays bind [].
#[test]
fn a_minimal_record_takes_the_defaults() {
    assert_eq!(
        write(json!({"missingRequirements": "tax", "advisoryRequirements": {"a": 1}, "feesCollector": null, "lossesCollector": "", "onboardingStatus": 0, "status": false})).values,
        vec![
            None,
            s("false"),
            s("[]"),
            s("[]"),
            None,
            None,
            None,
            None,
            s("0"),
            s("inactive"),
            s("inactive"),
            s("missing"),
            None,
            None,
            s("unknown"),
            s(""),
            s("unknown"),
            s("unknown"),
            None,
            s("4"),
        ]
    );
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(RECORDED, json!({"accountId": ["a"]}))),
        Err(Stall::ArrayBind("accountId"))
    );
    assert_eq!(
        plan(&fact(RECORDED, json!({"payoutAccountDashboard": {"k": 1}}))),
        Err(Stall::ObjectBind("payoutAccountDashboard"))
    );
    assert_eq!(
        plan(&fact(RECORDED, json!({"onboardingStatus": []}))),
        Err(Stall::ArrayBind("onboardingStatus"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(plan(&fact(RECORDED, json!("text"))), Err(Stall::Data));
    assert_eq!(
        plan(&fact("settlement.payout.created", json!("text"))),
        Ok(None)
    );
}
