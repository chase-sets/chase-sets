use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.alias-h_1";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn payload() -> Value {
    json!({
        "aliasHash": "h_1",
        "target": { "kind": "catalog-item", "targetId": "ci_1", "targetKey": "name" },
        "aliasText": "Pikachu",
        "normalizedAliasText": "pikachu",
        "aliasLanguageCode": "en",
        "sourceLanguageCode": null,
        "aliasType": "name-equivalent",
        "confidence": "high",
        "reviewStatus": "auto-accepted",
        "provenance": {
            "providerKey": "tcgdex",
            "observationId": "obs_1",
            "sourceCategory": "card",
            "sourceProfileKey": "tcgdex-card",
            "sourceProfileVersion": "3",
            "mappingFingerprint": "fp_1",
        },
        "evidence": { "b": 1, "a": [true] },
        "actor": "system",
        "policyVersion": "alias-policy/1",
    })
}

fn with(path: &[&str], value: Option<Value>) -> Value {
    let mut data = payload();
    let mut map = data.as_object_mut().unwrap();
    for name in &path[..path.len() - 1] {
        map = map.get_mut(*name).unwrap().as_object_mut().unwrap();
    }
    let last = path[path.len() - 1];
    match value {
        Some(value) => map.insert(last.into(), value),
        None => map.remove(last),
    };
    data
}

fn planned(kind: &str, stream: &str, data: Value) -> Result<Option<Plan>, Stop> {
    plan(&fact(kind, stream, data))
}

fn proposal(data: Value) -> (Statement, Option<Statement>) {
    match planned(PROPOSED, STREAM, data) {
        Ok(Some(Plan::Proposed { upsert, enqueue })) => (upsert, enqueue),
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

/// Catalog declares a replay-only group over the two alias tables, with no
/// revision of its own; its handler set is the alias module's own, wrapped
/// for the admin surface this port invalidates.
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
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    createProjectionHandlerSet({
      projectionName: "catalog-alias-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildCatalogAliasProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-alias-projection",
        surface: "catalog-aliases",
      }),
    }),"#
    ));
}

/// The statements are the incumbent's text (the shared review and enqueue
/// statements with their table and id column filled in), with their binds
/// in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        ITEM_UPSERT_SQL,
        REFERENCE_UPSERT_SQL,
        ITEM_LOOKUP_SQL,
        REFERENCE_LOOKUP_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    let review = ITEM_REVIEW_SQL.replace("catalog_item_aliases", "${table}");
    assert_eq!(incumbent.matches(&format!("`{review}`")).count(), 1);
    assert_eq!(
        REFERENCE_REVIEW_SQL,
        review.replace("${table}", "catalog_reference_record_aliases")
    );
    assert!(incumbent.contains(
        r#"for (const table of ["catalog_item_aliases", "catalog_reference_record_aliases"] as const) {"#
    ));
    assert!(incumbent.contains(
        "      [aliasHash, data.reviewStatus, data.actor, data.reason, data.policyVersion, recordedAt],"
    ));
    assert_eq!(incumbent.matches("db.query").count(), 7);
    let recompute = include_str!("../../alias-recompute.ts");
    let enqueue = ITEM_ENQUEUE_SQL
        .replace("catalog_item_alias_recompute_work", "${table}")
        .replace("catalog_item_id", "${idColumn}");
    assert_eq!(recompute.matches(&format!("`{enqueue}`")).count(), 1);
    assert_eq!(
        REFERENCE_ENQUEUE_SQL,
        enqueue
            .replace("${table}", "catalog_reference_record_alias_recompute_work")
            .replace("${idColumn}", "reference_record_id")
    );
    for line in [
        r#"const CATALOG_ITEM_WORK_TABLE = "catalog_item_alias_recompute_work";"#,
        r#"const REFERENCE_RECORD_WORK_TABLE = "catalog_reference_record_alias_recompute_work";"#,
        "  const ids = [...new Set(targetIds.map((targetId) => targetId.trim()).filter(Boolean))];",
        "    [ids, reason, source.eventType ?? null, source.streamId ?? null, source.recordedAt ?? null],",
    ] {
        assert_eq!(recompute.matches(line).count(), 1, "{line}");
    }
    for line in [
        "      const reviewedAt = data.reviewStatus === \"auto-accepted\" ? recordedAt : null;",
        "      if (data.target.kind === \"catalog-item\") {",
        "  const source = { eventType: \"catalog.alias.proposed\", streamId, recordedAt };",
        "  const source = { streamId, recordedAt };",
        "  if (!targetId) {",
        "  if (catalogItem.rows[0]?.catalog_item_id) {",
        "  if (referenceRecordId) {",
        "  if (!target.targetId) {",
    ] {
        assert_eq!(incumbent.matches(line).count(), 1, "{line}");
    }
    let domain = include_str!("../../../domain/domain.ts");
    assert!(domain.contains(r#"export const CATALOG_ALIAS_STREAM_PREFIX = "catalog.alias-";"#));
}

#[test]
fn a_catalog_item_proposal_upserts_and_enqueues_its_target() {
    let (upsert, enqueue) = proposal(payload());
    assert_eq!(upsert.sql, ITEM_UPSERT_SQL);
    assert_eq!(
        upsert.values,
        vec![
            s("h_1"),
            s("ci_1"),
            s("name"),
            s("Pikachu"),
            s("pikachu"),
            s("en"),
            None,
            s("name-equivalent"),
            s("high"),
            s("auto-accepted"),
            s("tcgdex"),
            s("obs_1"),
            s("card"),
            s("tcgdex-card"),
            s("3"),
            s("fp_1"),
            // serde_json's sorted member order; the column is jsonb, so the
            // order JavaScript would give is immaterial.
            s(r#"{"a":[true],"b":1}"#),
            s("system"),
            s("alias-policy/1"),
            s(AT),
            s(AT),
        ]
    );
    assert_eq!(
        enqueue,
        Some(Statement {
            sql: ITEM_ENQUEUE_SQL,
            values: vec![
                s(r#"{"ci_1"}"#),
                s("alias-proposed"),
                s(PROPOSED),
                s(STREAM),
                s(AT),
            ],
        })
    );
}

#[test]
fn only_auto_accepted_is_reviewed_on_proposal() {
    for status in [json!("accepted"), json!("pending"), json!(null)] {
        let (upsert, _) = proposal(with(&["reviewStatus"], Some(status)));
        assert_eq!(upsert.values[20], None);
    }
    let (upsert, _) = proposal(with(&["reviewStatus"], None));
    assert_eq!(upsert.values[9], None);
}

#[test]
fn any_other_kind_routes_to_reference_records() {
    for kind in [
        json!("reference-record"),
        json!("Catalog-Item"),
        json!(1),
        json!(null),
    ] {
        let mut data = with(&["target", "kind"], Some(kind));
        data["target"]["targetId"] = json!("rr_1");
        let (upsert, enqueue) = proposal(data);
        assert_eq!(upsert.sql, REFERENCE_UPSERT_SQL);
        assert_eq!(upsert.values[1], s("rr_1"));
        assert_eq!(enqueue.unwrap().sql, REFERENCE_ENQUEUE_SQL);
    }
    // A target that is not an object reads no kind, id or key.
    for target in [
        json!("catalog-item"),
        json!(["catalog-item"]),
        json!(7),
        json!(true),
    ] {
        let (upsert, enqueue) = proposal(with(&["target"], Some(target)));
        assert_eq!(upsert.sql, REFERENCE_UPSERT_SQL);
        assert_eq!(
            (upsert.values[1].clone(), upsert.values[2].clone()),
            (None, None)
        );
        assert_eq!(enqueue, None);
    }
}

#[test]
fn a_reference_target_without_a_truthy_id_enqueues_nothing() {
    for (id, bound) in [
        (None, None),
        (Some(json!(null)), None),
        (Some(json!("")), s("")),
        (Some(json!(0)), s("0")),
        (Some(json!(false)), s("false")),
    ] {
        let mut data = with(&["target", "targetId"], id);
        data["target"]["kind"] = json!("reference-record");
        let (upsert, enqueue) = proposal(data);
        assert_eq!(upsert.values[1], bound);
        assert_eq!(enqueue, None);
    }
}

#[test]
fn the_enqueued_id_is_trimmed_and_a_blank_one_dropped() {
    let (upsert, enqueue) = proposal(with(
        &["target", "targetId"],
        Some(json!("\u{feff} ci_\"1\\ \n")),
    ));
    assert_eq!(upsert.values[1], s("\u{feff} ci_\"1\\ \n"));
    assert_eq!(enqueue.unwrap().values[0], s(r#"{"ci_\"1\\"}"#));
    let (_, enqueue) = proposal(with(&["target", "targetId"], Some(json!(" \u{3000} "))));
    assert_eq!(enqueue, None);
    // U+0085 is not JavaScript whitespace.
    let (_, enqueue) = proposal(with(&["target", "targetId"], Some(json!("\u{85}"))));
    assert_eq!(enqueue.unwrap().values[0], s("{\"\u{85}\"}"));
}

#[test]
fn the_incumbents_throws_quarantine() {
    let poisoned = |data: Value| {
        assert_eq!(planned(PROPOSED, STREAM, data), Err(Stop::Poison));
    };
    for holder in ["target", "provenance"] {
        poisoned(with(&[holder], None));
        poisoned(with(&[holder], Some(json!(null))));
    }
    // `requireTargetId` on a Catalog Item alias.
    for id in [json!(null), json!(""), json!(0), json!(false)] {
        poisoned(with(&["target", "targetId"], Some(id)));
    }
    poisoned(with(&["target", "targetId"], None));
    // `trim` on a truthy id that is not a string, on either route, before
    // the binds this port stalls on.
    for id in [
        json!(5),
        json!(true),
        json!(["ci_1"]),
        json!({ "id": "ci_1" }),
    ] {
        poisoned(with(&["target", "targetId"], Some(id.clone())));
        let mut data = with(&["target", "targetId"], Some(id));
        data["target"]["kind"] = json!("reference-record");
        data["aliasText"] = json!(["stall"]);
        poisoned(data);
    }
    for kind in [ACCEPTED, REJECTED, REVOKED] {
        assert_eq!(
            planned(kind, "catalogs.alias-h_1", json!({})),
            Err(Stop::Poison)
        );
        assert_eq!(planned(kind, "catalog.alias", json!({})), Err(Stop::Poison));
    }
}

#[test]
fn arrays_objects_and_other_payloads_stall() {
    let (_, enqueue) = proposal(with(&["aliasText"], Some(json!(3.5))));
    assert!(enqueue.is_some());
    assert_eq!(
        proposal(with(&["confidence"], Some(json!(1e21)))).0.values[8],
        s("1e+21")
    );
    assert_eq!(
        planned(PROPOSED, STREAM, with(&["aliasText"], Some(json!(["a"])))),
        Err(Stop::ArrayBind("aliasText"))
    );
    assert_eq!(
        planned(
            PROPOSED,
            STREAM,
            with(&["provenance", "providerKey"], Some(json!({ "a": 1 })))
        ),
        Err(Stop::ObjectBind("provenance.providerKey"))
    );
    assert_eq!(
        planned(ACCEPTED, STREAM, json!({ "reason": ["x"] })),
        Err(Stop::ArrayBind("reason"))
    );
    for data in [json!("x"), json!([]), json!(null), json!(1)] {
        assert_eq!(planned(PROPOSED, STREAM, data.clone()), Err(Stop::Data));
        assert_eq!(planned(REVOKED, STREAM, data), Err(Stop::Data));
    }
    assert_eq!(
        planned("catalog.alias.viewed", STREAM, json!("x")),
        Ok(None)
    );
}

#[test]
fn the_evidence_is_its_json_text_or_null() {
    assert_eq!(proposal(with(&["evidence"], None)).0.values[16], None);
    assert_eq!(
        proposal(with(&["evidence"], Some(json!(null)))).0.values[16],
        s("null")
    );
    assert_eq!(
        proposal(with(&["evidence"], Some(json!("x")))).0.values[16],
        s(r#""x""#)
    );
}

#[test]
fn a_review_updates_both_tables_and_routes_by_the_stored_row() {
    for (kind, reason) in [
        (ACCEPTED, "alias-accepted"),
        (REJECTED, "alias-rejected"),
        (REVOKED, "alias-revoked"),
    ] {
        let planned = planned(
            kind,
            STREAM,
            json!({ "reviewStatus": "revoked", "actor": "usr_1", "policyVersion": 2 }),
        );
        assert_eq!(
            planned,
            Ok(Some(Plan::Reviewed {
                alias_hash: "h_1".into(),
                values: vec![s("h_1"), s("revoked"), s("usr_1"), None, s("2"), s(AT)],
                reason,
                stream: STREAM.into(),
                recorded_at: AT.into(),
            }))
        );
    }
    assert_eq!(
        enqueue(
            Target::ReferenceRecord,
            "rr_1",
            "alias-revoked",
            None,
            STREAM,
            AT
        ),
        Some(Statement {
            sql: REFERENCE_ENQUEUE_SQL,
            values: vec![s(r#"{"rr_1"}"#), s("alias-revoked"), None, s(STREAM), s(AT)],
        })
    );
    // An empty prefix match leaves an empty hash, as `slice` does.
    assert!(matches!(
        planned(REVOKED, "catalog.alias-", json!({})),
        Ok(Some(Plan::Reviewed { alias_hash, .. })) if alias_hash.is_empty()
    ));
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let (key, patch) = invalidation(&fact(PROPOSED, STREAM, payload()));
    assert_eq!(key, format!("catalog-aliases:{STREAM}"));
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": PROJECTION,
            "topics": ["catalog:admin:catalog-aliases"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": format!("catalog-aliases:{STREAM}"),
                "value": { "surface": "catalog-aliases", "id": STREAM, "eventType": PROPOSED },
            }],
        })
    );
    let (key, _) = invalidation(&fact(REVOKED, "", json!({})));
    assert_eq!(key, format!("catalog-aliases:{REVOKED}"));
    let wrapper =
        include_str!("../../../../../support/projection-support/realtime-invalidation.ts");
    for line in [
        "const id = event.streamId || eventType;",
        "const topics = [catalogRealtimeTopics.adminSurface(input.surface)];",
        "patchKey: `${input.surface}:${id}`,",
        "recordedAt: event.timing.recordedAt,",
        "topicPolicyManifest: catalogRealtimeTopicPolicyManifest,",
        "sourceGlobalPosition: event.globalPosition,",
    ] {
        assert_eq!(wrapper.matches(line).count(), 1, "{line}");
    }
}

/// The policy is Catalog's manifest: its surfaces, in its order.
#[test]
fn the_topic_policy_is_catalogs_manifest() {
    let topics = include_str!("../../../../../support/realtime-support/topics.ts");
    let listed = format!(
        "export const catalogAdminRealtimeSurfaces = [\n{}] as const;",
        ADMIN_SURFACES
            .iter()
            .map(|s| format!("  \"{s}\",\n"))
            .collect::<String>()
    );
    assert!(topics.contains(&listed), "{listed}");
    assert!(catalog_topic(&admin_topic()));
    for topic in ["catalog:admin:other", "catalog:admin", "item:h_1"] {
        assert!(!catalog_topic(topic), "{topic}");
    }
}

#[test]
fn text_arrays_escape_like_node_postgres() {
    assert_eq!(text_array(&["a"]), r#"{"a"}"#);
    assert_eq!(text_array(&[r#"a"b\c"#]), r#"{"a\"b\\c"}"#);
    assert_eq!(text_array(&["", "x,y"]), r#"{"","x,y"}"#);
}
