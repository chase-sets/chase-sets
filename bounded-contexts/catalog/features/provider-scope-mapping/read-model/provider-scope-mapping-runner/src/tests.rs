use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "catalog.provider-scope-mapping-map_1".into(),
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:catalog.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Catalog's worker graph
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

/// Catalog declares a truncating group over its one table, with no
/// revision of its own; its handler set is the provider scope mapping
/// module's own.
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
        r#"      {
        projectionName: "catalog-provider-scope-mapping-projection",
        handlers: buildProviderScopeMappingProjectionHandlers(deps.db),
      },"#
    ));
}

/// Every statement is the incumbent's text, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [PROPOSED_SQL, REVIEW_SQL] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query").count(), 2);
    assert_eq!(
        incumbent
            .matches("applyProviderScopeMappingReview(\n        db,\n        event.streamId,")
            .count(),
        3
    );
    for call in [
        "const reviewedAt = data.reviewStatus === \"auto-accepted\" ? recordedAt : null;",
        "const mappingId = extractIdFromStreamId(streamId, CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX);",
        "[mappingId, data.reviewStatus, data.actor, data.reason, data.policyVersion, recordedAt],",
        "      data.mappingId,\n      data.scopeRecordId,\n      data.providerKey,\n      data.unitKey,\n      data.coordinates.productLineId,\n      data.coordinates.seriesId,\n      data.coordinates.setId,\n      data.coordinates.setName,\n      JSON.stringify(data.coordinates.language),\n      data.confidence,\n      data.reviewStatus,\n      JSON.stringify(data.provenance),\n      JSON.stringify(data.evidence),\n      data.disposition ?? null,\n      data.dispositionReason ?? null,\n      data.actor,\n      data.policyVersion,\n      recordedAt,\n      reviewedAt,\n",
    ] {
        assert_eq!(incumbent.matches(call).count(), 1, "{call}");
    }
    let domain = include_str!("../../../domain/domain.ts");
    assert!(domain.contains(&format!(
        "export const CATALOG_PROVIDER_SCOPE_MAPPING_STREAM_PREFIX = \"{MAPPING_STREAM_PREFIX}\";"
    )));
}

fn proposal() -> Value {
    json!({
        "mappingId": "map_1",
        "scopeRecordId": "scope_1",
        "providerKey": "provider",
        "unitKey": "unit_1",
        "coordinates": {
            "productLineId": "pl_1",
            "seriesId": null,
            "setId": "set_1",
            "setName": "Set One",
            "language": {"code": "en"}
        },
        "confidence": "exact",
        "reviewStatus": "proposed",
        "provenance": {"source": "fixture"},
        "evidence": {"score": 1e21},
        "actor": "usr_1",
        "policyVersion": "v1"
    })
}

#[test]
fn a_proposal_upserts_the_mapping() {
    assert_eq!(
        planned(PROPOSED, proposal()),
        Statement {
            sql: PROPOSED_SQL,
            values: vec![
                s("map_1"),
                s("scope_1"),
                s("provider"),
                s("unit_1"),
                s("pl_1"),
                None,
                s("set_1"),
                s("Set One"),
                s(r#"{"code":"en"}"#),
                s("exact"),
                s("proposed"),
                s(r#"{"source":"fixture"}"#),
                s(r#"{"score":1e+21}"#),
                None,
                None,
                s("usr_1"),
                s("v1"),
                s(AT),
                None,
            ],
        }
    );
}

/// Only the exact string is auto-accepted; JSON.stringify of an absent
/// member binds NULL and of a null member the text null.
#[test]
fn auto_acceptance_and_absent_json_members() {
    let mut data = proposal();
    data["reviewStatus"] = json!("auto-accepted");
    data["provenance"] = Value::Null;
    data.as_object_mut().unwrap().remove("evidence");
    data["coordinates"]
        .as_object_mut()
        .unwrap()
        .remove("language");
    let values = planned(PROPOSED, data).values;
    assert_eq!(values[18], s(AT));
    assert_eq!(values[8], None);
    assert_eq!(values[11], s("null"));
    assert_eq!(values[12], None);
    for other in [json!("Auto-accepted"), json!(true), Value::Null] {
        let mut data = proposal();
        data["reviewStatus"] = other.clone();
        assert_eq!(planned(PROPOSED, data).values[18], None, "{other}");
    }
}

/// `data.disposition ?? null` and `data.dispositionReason ?? null` bind
/// as node-postgres prepares them; arrays and objects stall like any member.
#[test]
fn a_no_equivalent_proposal_binds_its_disposition_and_reason() {
    let mut data = proposal();
    data["disposition"] = json!("no-equivalent");
    data["dispositionReason"] = json!("No such set");
    let values = planned(PROPOSED, data).values;
    assert_eq!(
        values[13..15].to_vec(),
        vec![s("no-equivalent"), s("No such set")]
    );
    let mut data = proposal();
    data["disposition"] = Value::Null;
    data["dispositionReason"] = json!(7.0);
    let values = planned(PROPOSED, data).values;
    assert_eq!(values[13..15].to_vec(), vec![None, s("7")]);
    let mut data = proposal();
    data["dispositionReason"] = json!(["x"]);
    assert_eq!(
        plan(&fact(PROPOSED, data)),
        Err(Stop::ArrayBind("dispositionReason"))
    );
}

#[test]
fn reviews_take_the_mapping_id_from_the_stream() {
    for kind in [ACCEPTED, REJECTED, REVOKED] {
        assert_eq!(
            planned(
                kind,
                json!({"reviewStatus": "accepted", "actor": "usr_2", "reason": null, "policyVersion": 3})
            ),
            Statement {
                sql: REVIEW_SQL,
                values: vec![s("map_1"), s("accepted"), s("usr_2"), None, s("3"), s(AT)],
            },
            "{kind}"
        );
    }
}

/// extractIdFromStreamId throws before any bind on a stream outside the
/// mapping prefix; a proposal reads no stream id.
#[test]
fn another_stream_poisons_every_review_but_not_a_proposal() {
    for kind in [ACCEPTED, REJECTED, REVOKED] {
        let mut row = fact(kind, json!({"reviewStatus": ["x"]}));
        row.stream = "catalog.provider-scope-mappings-map_1".into();
        assert_eq!(plan(&row), Err(Stop::Poison("streamId")), "{kind}");
    }
    let mut row = fact(PROPOSED, proposal());
    row.stream = "catalog.scope-1".into();
    assert!(matches!(plan(&row), Ok(Some(_))));
}

/// `data.coordinates.productLineId` throws on missing or null coordinates,
/// before any stall; another non-object reads as undefined members.
#[test]
fn missing_coordinates_poison_a_proposal() {
    for coordinates in [None, Some(Value::Null)] {
        let mut data = proposal();
        data["mappingId"] = json!(["x"]);
        match coordinates {
            Some(value) => data["coordinates"] = value,
            None => {
                data.as_object_mut().unwrap().remove("coordinates");
            }
        }
        assert_eq!(
            plan(&fact(PROPOSED, data)),
            Err(Stop::Poison("coordinates"))
        );
    }
    let mut data = proposal();
    data["coordinates"] = json!("pl_1");
    let values = planned(PROPOSED, data).values;
    assert_eq!(values[4..9].to_vec(), vec![None; 5]);
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    let mut data = proposal();
    data["unitKey"] = json!(["a"]);
    assert_eq!(plan(&fact(PROPOSED, data)), Err(Stop::ArrayBind("unitKey")));
    let mut data = proposal();
    data["coordinates"]["setName"] = json!({"en": "x"});
    assert_eq!(
        plan(&fact(PROPOSED, data)),
        Err(Stop::ObjectBind("setName"))
    );
    assert_eq!(
        plan(&fact(REVOKED, json!({"reason": {"k": 1}}))),
        Err(Stop::ObjectBind("reason"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact(
            "catalog.provider-scope-mapping.viewed",
            json!("text")
        )),
        Ok(None)
    );
}
