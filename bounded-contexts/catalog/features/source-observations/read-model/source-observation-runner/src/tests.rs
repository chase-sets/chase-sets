use super::*;
use crate::observations::{HALVES, Half, SET_SUMMARY_FIELDS, assembled, completed, decode, header};
use crate::sql::*;
use serde_json::{Map, json};

const AT: &str = "2026-12-01T00:00:00.000Z";
const PROJECTION_TS: &str = include_str!("../../projection.ts");
const SUMMARY_TS: &str = include_str!("../../integration-scope-summary.ts");
const CANDIDATE_TS: &str = include_str!("../../catalog-merge-candidate-projection.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    let stream = if kind.contains("merge-candidate") {
        "catalog.merge-candidate-mc_1"
    } else {
        "catalog.source-observation-so_1"
    };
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

fn observed(action: &str, payload: Value) -> Result<Option<Action>, Stop> {
    plan(&fact(
        &format!("catalog.source-observation.{action}"),
        payload,
    ))
}

fn candidate(action: &str, payload: Value) -> Result<Vec<Statement>, Stop> {
    match plan(&fact(&format!("catalog.merge-candidate.{action}"), payload))? {
        Some(Action::Statements(statements)) => Ok(statements),
        other => panic!("{other:?}"),
    }
}

fn scoped(action: &str, payload: Value) -> Statement {
    match observed(action, payload) {
        Ok(Some(Action::Scoped(change))) => {
            assert_eq!(change.observation, change.write.values[0]);
            change.write
        }
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn with(mut value: Value, changes: Value) -> Value {
    for (name, change) in changes.as_object().unwrap() {
        value[name] = change.clone();
    }
    value
}

fn without(mut value: Value, names: &[&str]) -> Value {
    for name in names {
        value.as_object_mut().unwrap().remove(*name);
    }
    value
}

#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    assert!(REPLAY.valid());
    assert_eq!(CHECKPOINT, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(LEASE, format!("projection-group:catalog.{PROJECTION}"));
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

/// Catalog declares a truncating group over its four tables, with no revision
/// of its own.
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
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      projectionName: "catalog-source-observation-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildSourceObservationProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-source-observation-projection",
        surface: "source-observations",
        shouldInvalidate: shouldInvalidateSourceObservationEvent,
      }),"#
    ));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let runtime = include_str!("../../../api/runtime.ts");
    let summaries = include_str!("../../../domain/mtgjson-set-summary.ts");
    let chunks = include_str!("../../../domain/source-observation-payload-chunks.ts");
    let pins = [
        (
            PROJECTION_TS,
            "export function repairLegacyYgojsonSetNormalizedObservation(",
            "",
            0x17e7_5fe9_e2cd_5659,
        ),
        (
            SUMMARY_TS,
            "export function sourceObservationProductLineIdExpression(",
            "",
            0xaa25_d807_5326_97a8,
        ),
        (
            CANDIDATE_TS,
            "export function buildCatalogMergeCandidateProjectionHandlers(",
            "",
            0x25c1_b46b_c5fe_44c9,
        ),
        (
            summaries,
            "export const MTGJSON_SET_SUMMARY_FIELDS",
            "",
            0xe4e5_fe82_7f8e_1d9e,
        ),
        (
            chunks,
            "export function decodeSourceObservationPayloadChunks(",
            "",
            0xaf30_d5b1_d73e_ee1b,
        ),
        (
            runtime,
            "function shouldInvalidateSourceObservationEvent(",
            "function hasNormalizedEvidenceChunkCount(",
            0xd3f2_24b2_806b_013f,
        ),
        (
            runtime,
            "function hasNormalizedEvidenceChunkCount(",
            "\n}\n",
            0xb78e_1a91_6dfb_9c0a,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace("\r\n", "\n");
            let start = text.find(from).unwrap_or_else(|| panic!("{from}"));
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap_or_else(|| panic!("{to}")),
            };
            let bytes = text[start..end].bytes();
            let hash = bytes.fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
    assert!(chunks.contains(&format!(
        "SOURCE_OBSERVATION_PAYLOAD_ENCODING = \"{ENCODING}\";"
    )));
    let fields: Vec<String> = SET_SUMMARY_FIELDS
        .iter()
        .map(|field| format!("\"{field}\","))
        .collect();
    assert!(words(summaries).contains(&format!("= [ {} ] as const;", fields.join(" "))));
    assert!(PROJECTION_TS.contains(&format!("\"{OBSERVATION_STREAM_PREFIX}\"")));
    assert!(CANDIDATE_TS.contains(&format!("\"{CANDIDATE_STREAM_PREFIX}\"")));
}

fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A source with its interpolated helpers expanded from their own text.
fn expanded(source: &str) -> String {
    let mut source = source.replace(
        "${sourceObservationIntegrationScopeSummaryTable}",
        "catalog_source_observation_integration_scope_summaries",
    );
    for name in [
        "ProductLineId",
        "ProductLineName",
        "ExpansionId",
        "ExpansionName",
        "SeriesId",
        "SeriesName",
    ] {
        let helper = format!("export function sourceObservation{name}Expression(");
        let body = &SUMMARY_TS[SUMMARY_TS.find(&helper).unwrap()..];
        let body = body.split("return `").nth(1).unwrap();
        // The body holds `${prefix}` alone.
        let body = body.split("`;").next().unwrap().replace("${prefix}", "");
        source = source.replace(&format!("${{sourceObservation{name}Expression()}}"), &body);
    }
    words(&source)
}

/// Every statement is the incumbent's text but for its spacing. The ones that
/// read a jsonb column read it as text.
#[test]
fn the_statements_are_the_incumbent_text() {
    let quoted = |sql: &str| format!("`{}`", words(sql));
    let once = |source: &str, sql: &str| {
        assert_eq!(source.matches(sql).count(), 1, "{sql}");
    };
    let summary = expanded(SUMMARY_TS);
    for sql in [SCOPE_KEY_SQL, DELETE_SUMMARY_SQL, SUMMARY_SQL] {
        once(&summary, &quoted(sql));
    }
    let candidates = words(CANDIDATE_TS);
    for sql in [
        CANDIDATE_SQL,
        DELETE_MEMBERS_SQL,
        DELETE_MEMBER_SQL,
        MEMBER_SQL,
        REVIEW_SQL,
        APPLIED_SQL,
    ] {
        once(&candidates, &quoted(sql));
    }
    assert_eq!(candidates.matches(&quoted(STALE_SQL)).count(), 2);
    assert_eq!(candidates.matches("db.query(").count(), 8);

    let projection = words(PROJECTION_TS);
    let columns = "record_event_type, record_data, expected_chunk_count, encoded_chunks";
    let read = format!("SELECT {columns} FROM ${{table}} WHERE observation_id = $1");
    once(&projection, &format!("`{read}`"));
    for sql in [
        PROMOTED_SQL,
        REFERENCE_PROMOTED_SQL,
        PLAN_SQL,
        REFERENCE_PLAN_SQL,
        REJECTED_SQL,
        DEFERRED_SQL,
        PAYLOAD_HEADER_SQL,
        EVIDENCE_HEADER_SQL,
    ] {
        once(&projection, &quoted(sql));
    }
    for chunk in [PAYLOAD_CHUNK_SQL, EVIDENCE_CHUNK_SQL] {
        let returned = "RETURNING record_event_type, record_data::text, encoded_chunks::text";
        assert!(chunk.ends_with(returned));
        once(
            &projection,
            &quoted(&chunk.replace("::text", "")).replace("($5)", "($5::text)"),
        );
    }
    for half in HALVES {
        once(&projection, &format!("\"{}\"", half.delete_sql()));
        let table = half.delete_sql().split(' ').nth(2).unwrap();
        once(&projection, &format!("\"{table}\""));
        let read = read.replace("${table}", table);
        assert_eq!(
            words(half.read_sql()),
            read.replace(columns, "encoded_chunks::text")
        );
    }
    let promotion = projection
        .split("const promotionConflictUpdates = input.writePromotionState ? `")
        .nth(1)
        .unwrap();
    let promotion = promotion.split('`').next().unwrap();
    for (sql, updates) in [
        (OBSERVATION_AND_PROMOTION_SQL, format!("{promotion} ")),
        (OBSERVATION_SQL, String::new()),
    ] {
        let text = projection.replace("${promotionConflictUpdates} ", &updates);
        once(&text, &quoted(sql));
    }
}

fn record() -> Value {
    json!({
        "observationId": "so_1", "syncRunId": " run_1 ", "providerKey": "scryfall",
        "externalKey": "card:1", "sourceUrl": "https://example.test/1", "languageCode": "en",
        "sourceRecordHash": "hash_1", "sourceUpdatedAt": null, "observedAt": AT,
        "sourceProfileKey": " Scryfall-Card ", "sourceProfileVersion": " v1 ",
        "sourceMappingFingerprint": "map_1", "normalized": { "kind": "card" },
        "sourcePayload": { "id": 1 }, "promotionProfileKey": "Kept", "status": "promoted",
        "statusReason": "why", "promotedCatalogItemId": "ci_1", "promotedAt": AT
    })
}

#[test]
fn a_whole_observation_is_upserted_in_the_state_its_fact_gives_it() {
    let recorded = scoped("recorded", record());
    assert_eq!(recorded.sql, OBSERVATION_AND_PROMOTION_SQL);
    let expected = [
        s("so_1"),
        s("run_1"),
        s("scryfall"),
        s("card:1"),
        s("https://example.test/1"),
        s("en"),
        s("hash_1"),
        None,
        s(AT),
        s("scryfall-card"),
        s("v1"),
        s("map_1"),
        s(r#"{"kind":"card"}"#),
        s(r#"{"id":1}"#),
        s("observed"),
        None,
        None,
        None,
        None,
        s("Kept"),
        None,
        None,
        s(AT),
    ];
    assert_eq!(recorded.values, expected);
    let changed = scoped("changed", record());
    assert_eq!(changed.sql, OBSERVATION_SQL);
    assert_eq!(
        changed.values[14..19],
        [s("changed"), None, None, None, None]
    );
    let refreshed = scoped("refreshed", record());
    assert_eq!(refreshed.sql, OBSERVATION_AND_PROMOTION_SQL);
    assert_eq!(
        refreshed.values[14..19],
        [s("promoted"), s("why"), s("ci_1"), None, s(AT)]
    );
    // A null half is still a half the fact carries.
    let null = scoped("recorded", with(record(), json!({ "sourcePayload": null })));
    assert_eq!(null.values[13], s("null"));
    for (run, bound) in [
        (json!("  "), None),
        (json!(null), None),
        (json!("r"), s("r")),
    ] {
        let row = scoped("recorded", with(record(), json!({ "syncRunId": run })));
        assert_eq!(row.values[1], bound);
    }
}

#[test]
fn an_observation_without_its_source_profile_is_refused() {
    for change in [
        json!({ "sourceProfileKey": " " }),
        json!({ "sourceProfileVersion": "Legacy" }),
        json!({ "sourceMappingFingerprint": null }),
        json!({ "sourceMappingFingerprint": 7 }),
        json!({ "syncRunId": 7 }),
        // The throw comes whatever is bound beside it.
        json!({ "sourceProfileKey": "legacy", "externalKey": ["x"] }),
    ] {
        let row = with(record(), change.clone());
        assert_eq!(observed("recorded", row), Err(Stop::Poison), "{change}");
    }
    let row = with(record(), json!({ "externalKey": ["x"] }));
    assert_eq!(
        observed("recorded", row),
        Err(Stop::Unported("externalKey"))
    );
}

#[test]
fn a_ygojson_set_takes_its_own_id_when_it_has_none() {
    let bound = |normalized: &Value| {
        let change = json!({ "providerKey": "ygojson", "normalized": normalized });
        let text = scoped("recorded", with(record(), change)).values[12].clone();
        serde_json::from_str::<Value>(&text.unwrap()).unwrap()
    };
    let set = json!({ "kind": "yugioh-set-reference", "ygojsonId": " y1 " });
    assert_eq!(bound(&set), with(set.clone(), json!({ "setId": " y1 " })));
    for kept in [
        with(set.clone(), json!({ "setId": "s1" })),
        with(set.clone(), json!({ "ygojsonId": " " })),
        with(set.clone(), json!({ "kind": "card" })),
        json!("text"),
    ] {
        assert_eq!(bound(&kept), kept);
    }
    let null = json!({ "providerKey": "ygojson", "normalized": null });
    assert_eq!(
        observed("recorded", with(record(), null)),
        Err(Stop::Poison)
    );
    let other = scoped("recorded", with(record(), json!({ "normalized": set })));
    assert!(!other.values[12].as_ref().unwrap().contains("setId"));
}

#[test]
fn an_mtgjson_set_keeps_only_its_summary() {
    let bound = |provider: &str, payload: &Value| {
        let change = json!({ "providerKey": provider, "sourcePayload": payload });
        let text = scoped("recorded", with(record(), change)).values[13].clone();
        serde_json::from_str::<Value>(&text.unwrap()).unwrap()
    };
    let payload = json!({ "card": 1, "set": { "cards": [1], "name": "Set", "block": null } });
    assert_eq!(
        bound("mtgjson", &payload),
        json!({ "card": 1, "set": { "name": "Set", "block": null } })
    );
    assert_eq!(bound("scryfall", &payload), payload);
    for whole in [
        json!({ "set": { "code": "S" } }),
        json!({ "set": [1] }),
        json!([1]),
    ] {
        assert_eq!(bound("mtgjson", &whole), whole);
    }
}

fn split() -> Value {
    with(
        without(record(), &["normalized", "sourcePayload"]),
        json!({
            "sourcePayloadEncoding": ENCODING, "sourcePayloadChunkCount": 2,
            "normalizedEvidenceEncoding": ENCODING, "normalizedEvidenceChunkCount": 1
        }),
    )
}

#[test]
fn a_header_opens_an_assembly_for_each_half_it_announces() {
    let opened = |row: Value| match observed("recorded", row) {
        Ok(Some(Action::Statements(opened))) => opened,
        other => panic!("{other:?}"),
    };
    let both = opened(split());
    assert_eq!(sqls(&both), [PAYLOAD_HEADER_SQL, EVIDENCE_HEADER_SQL]);
    let stored = both[0].values[3].clone().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&stored).unwrap(), split());
    assert_eq!(both[0].values[..3], [s("so_1"), s("hash_1"), s(RECORDED)]);
    assert_eq!(both[0].values[4..], [s("2"), s(AT)]);
    assert_eq!(both[1].values[4], s("1"));
    // One half inline, the other in chunks.
    let evidence = without(split(), &["sourcePayloadEncoding"]);
    let evidence = opened(with(evidence, json!({ "sourcePayload": 1 })));
    assert_eq!(sqls(&evidence), [EVIDENCE_HEADER_SQL]);
    for change in [
        json!({ "sourcePayloadChunkCount": 0 }),
        json!({ "normalizedEvidenceChunkCount": 1.5 }),
        json!({ "normalizedEvidenceChunkCount": "1" }),
        json!({ "sourcePayloadEncoding": "gzip", "normalizedEvidenceEncoding": null }),
    ] {
        let row = with(split(), change.clone());
        assert_eq!(observed("recorded", row), Err(Stop::Poison), "{change}");
    }
}

#[test]
fn a_chunk_is_appended_and_the_last_one_completes_its_half() {
    let chunk = |action: &str, index: Value, count: Value| {
        let row = json!({
            "observationId": "so_1", "sourceRecordHash": "hash_1", "chunkIndex": index,
            "chunkCount": count, "encodedPayload": "e30=", "encodedNormalizedEvidence": "MQ=="
        });
        observed(action, row).map(|planned| match planned {
            Some(Action::Chunk(chunk)) => chunk,
            other => panic!("{other:?}"),
        })
    };
    let source = "source-payload-chunk-recorded";
    let first = chunk(source, json!(0), json!(2)).unwrap();
    assert_eq!((first.half, first.completes), (Half::Source, None));
    assert_eq!(first.append.sql, PAYLOAD_CHUNK_SQL);
    assert_eq!(
        first.append.values,
        [s("so_1"), s("hash_1"), s("0"), s("2"), s("e30="), s(AT)]
    );
    let last = chunk(source, json!(1), json!(2)).unwrap();
    assert_eq!(last.completes, Some(2.0));
    for (index, count) in [
        (json!(-1), json!(2)),
        (json!(0.5), json!(2)),
        (json!("0"), json!(2)),
        (json!(0), json!(null)),
    ] {
        assert_eq!(chunk(source, index, count), Err(Stop::Poison));
    }
    let evidence = "normalized-evidence-chunk-recorded";
    let evidence = chunk(evidence, json!(0), json!(1)).unwrap();
    assert_eq!(evidence.half, Half::Evidence);
    assert_eq!(evidence.append.sql, EVIDENCE_CHUNK_SQL);
    assert_eq!(evidence.append.values[4], s("MQ=="));
}

#[test]
fn chunks_decode_to_the_payload_they_were_cut_from() {
    // {"n":"\u{c6}"} cut inside its two-byte character.
    let cut = json!(["eyJuIjoiww==", "hiJ9"]);
    assert_eq!(decode(&cut, 2.0), Ok(json!({ "n": "\u{c6}" })));
    assert_eq!(decode(&json!(["MQ=="]), 1.0), Ok(json!(1)));
    for (chunks, expected) in [
        (json!(["MQ=="]), 2.0),
        (json!([]), 0.0),
        (json!([1]), 1.0),
        (json!("MQ=="), 1.0),
        // An open list.
        (json!(["Ww=="]), 1.0),
    ] {
        assert_eq!(decode(&chunks, expected), Err(Stop::Poison), "{chunks}");
    }
    // Node reads these texts. This port does not.
    for odd in ["MQ", "MQ=", "M Q==", "MQ-_"] {
        assert_eq!(decode(&json!([odd]), 1.0), Err(Stop::Unported("base64")));
    }
    // 1e999 and a lone surrogate.
    for odd in ["MWU5OTk=", "Ilx1ZDgwMCI="] {
        let read = decode(&json!([odd]), 1.0);
        assert_eq!(read, Err(Stop::Unported("json")), "{odd}");
    }
}

#[test]
fn an_observation_is_written_once_both_halves_are_there() {
    let announced = header(split()).unwrap();
    assert_eq!(header(json!([])), Err(Stop::Poison));
    let evidence = |chunks: Option<&Value>| completed(&announced, Half::Evidence, chunks);
    assert_eq!(evidence(None), Ok(None));
    assert_eq!(evidence(Some(&json!([]))), Ok(None));
    assert_eq!(evidence(Some(&json!(["MQ=="]))), Ok(Some(json!(1))));
    let uncounted = completed(&Map::new(), Half::Source, Some(&json!([])));
    assert_eq!(uncounted, Ok(None));
    let write = |kind: &str, source, evidence| assembled(kind, &announced, source, evidence, AT);
    for (source, evidence) in [
        (None, Some(json!(1))),
        (Some(json!(null)), Some(json!(1))),
        (Some(json!(1)), None),
    ] {
        assert_eq!(write(RECORDED, source, evidence), Ok(None));
    }
    let (source, normalized) = (json!({ "id": 1 }), json!({ "kind": "card" }));
    let halves = || (Some(source.clone()), Some(normalized.clone()));
    let (first, second) = halves();
    let written = write(RECORDED, first, second).unwrap().unwrap();
    assert_eq!(written.write, scoped("recorded", record()));
    let (first, second) = halves();
    assert_eq!(write("other", first, second), Err(Stop::Poison));
}

#[test]
fn a_review_fact_updates_the_observation_its_stream_names() {
    let marked = json!({
        "catalogItemId": "ci_1", "referenceRecordId": "ref_1", "promotedAt": AT,
        "promotionProfileKey": " Key ", "promotionProfileVersion": "v2",
        "promotionPlanFingerprint": "plan_1", "reason": "why", "reviewStatus": "changed"
    });
    for (action, sql, target) in [
        ("promoted", PROMOTED_SQL, "ci_1"),
        ("reference-promoted", REFERENCE_PROMOTED_SQL, "ref_1"),
    ] {
        let row = scoped(action, marked.clone());
        assert_eq!(row.sql, sql);
        let markers = [s("key"), s("v2"), s("plan_1"), s(AT)];
        assert_eq!(row.values[..3], [s("so_1"), s(target), s(AT)]);
        assert_eq!(row.values[3..], markers);
        let unmarked = without(marked.clone(), &["promotionPlanFingerprint"]);
        assert_eq!(observed(action, unmarked), Err(Stop::Poison));
    }
    for (action, sql, target) in [
        ("promotion-plan-recorded", PLAN_SQL, "ci_1"),
        (
            "reference-promotion-plan-recorded",
            REFERENCE_PLAN_SQL,
            "ref_1",
        ),
    ] {
        let Ok(Some(Action::Statements(rows))) = observed(action, marked.clone()) else {
            panic!("{action}")
        };
        assert_eq!(sqls(&rows), [sql]);
        // A plan's markers are bound as they are.
        let markers = [s(" Key "), s("v2"), s("plan_1"), s(AT)];
        assert_eq!(rows[0].values[..2], [s("so_1"), s(target)]);
        assert_eq!(rows[0].values[2..], markers);
    }
    let rejected = scoped("rejected", marked.clone());
    assert_eq!(rejected.sql, REJECTED_SQL);
    assert_eq!(rejected.values, [s("so_1"), s("why"), s(AT)]);
    let deferred = scoped("deferred", marked.clone());
    assert_eq!(deferred.sql, DEFERRED_SQL);
    assert_eq!(deferred.values, [s("so_1"), s("changed"), s("why"), s(AT)]);
    let mut row = fact("catalog.source-observation.rejected", marked);
    row.stream = "catalog.other-so_1".into();
    assert_eq!(plan(&row), Err(Stop::Poison));
}

fn member() -> Value {
    json!({
        "observationId": "so_1", "syncRunId": null, "providerKey": "p", "externalKey": "e",
        "sourceRecordHash": "h", "sourceProfileKey": "k", "sourceProfileVersion": "v",
        "sourceMappingFingerprint": "m", "observedAt": AT, "addedAt": AT
    })
}

fn snapshot() -> Value {
    json!({
        "identity": { "scopeRecordId": "scope_1" }, "identityFingerprint": "id_1",
        "syncRunIds": ["run_1"], "matches": { "catalogItemId": null, "productIds": [] },
        "proposedCatalogItemFacts": { "title": "T" }, "conflicts": [], "warnings": null,
        "proposedExternalCatalogItemReferences": [], "proposedExternalProductReferences": [],
        "promotionIntent": "create", "membership": [member()]
    })
}

fn sqls(statements: &[Statement]) -> Vec<&'static str> {
    statements.iter().map(|statement| statement.sql).collect()
}

const REPLACED: [&str; 3] = [CANDIDATE_SQL, DELETE_MEMBERS_SQL, MEMBER_SQL];

#[test]
fn a_candidate_snapshot_replaces_its_row_and_members() {
    let row = json!({ "status": "ready", "snapshot": snapshot() });
    let created = candidate("created", row).unwrap();
    assert_eq!(sqls(&created), REPLACED);
    let expected = [
        s("mc_1"),
        s("scope_1"),
        s("id_1"),
        s(r#"["run_1"]"#),
        s("ready"),
        None,
        s(r#"{"scopeRecordId":"scope_1"}"#),
        None,
        s("[]"),
        s(r#"{"title":"T"}"#),
        s("[]"),
        s("[]"),
        s("[]"),
        s("null"),
        // No fieldProvenance.
        None,
        s("create"),
        // A creation without its time takes the fact's.
        s(AT),
        s(AT),
        None,
        s("4"),
    ];
    assert_eq!(created[0].values, expected);
    assert_eq!(created[1].values, [s("mc_1")]);
    assert_eq!(created[2].values[..3], [s("mc_1"), s("so_1"), None]);
    let named = json!({
        "candidateId": "mc_9", "status": "ready", "snapshot": snapshot(),
        "audit": { "reason": "r" }, "createdAt": "then"
    });
    let created = candidate("created", named.clone()).unwrap();
    assert_eq!(created[0].values[0], s("mc_9"));
    assert_eq!(created[0].values[16], s("then"));
    let refreshed = candidate("refreshed", named.clone()).unwrap();
    assert_eq!(refreshed[0].values[16], None);
    let updated = candidate("updated", named.clone()).unwrap();
    assert_eq!(updated[0].values[5], s("Candidate updated: r"));
    for change in [
        json!({ "snapshot": null }),
        json!({ "snapshot": with(snapshot(), json!({ "identity": null })) }),
        json!({ "snapshot": with(snapshot(), json!({ "membership": {} })) }),
        json!({ "snapshot": with(snapshot(), json!({ "membership": [null] })) }),
        json!({ "audit": null }),
    ] {
        let row = with(named.clone(), change.clone());
        assert_eq!(candidate("updated", row), Err(Stop::Poison), "{change}");
    }
}

#[test]
fn a_split_writes_both_candidates() {
    let blocked = json!({ "conflicts": [{ "severity": "blocking" }] });
    let row = json!({
        "status": "ready", "remainingSnapshot": snapshot(), "splitCandidateId": "mc_2",
        "splitSnapshot": with(snapshot(), blocked), "audit": { "reason": "r" }, "splitAt": AT
    });
    let split = candidate("split", row.clone()).unwrap();
    assert_eq!(sqls(&split), [REPLACED, REPLACED].concat());
    assert_eq!(split[0].values[4..6], [s("ready"), s("Candidate split: r")]);
    assert_eq!(split[0].values[19], s("4"));
    let created = &split[3].values;
    assert_eq!(created[0], s("mc_2"));
    assert_eq!(
        created[4..6],
        [s("has-conflicts"), s("Candidate split from mc_1: r")]
    );
    assert_eq!(created[16], s(AT));
    // The new candidate's version is its own stream's.
    assert_eq!(created[19], None);
    let calm = with(row.clone(), json!({ "splitSnapshot": snapshot() }));
    assert_eq!(candidate("split", calm).unwrap()[3].values[4], s("ready"));
    for conflicts in [json!(null), json!("x"), json!([null])] {
        let odd = with(snapshot(), json!({ "conflicts": conflicts }));
        let row = with(row.clone(), json!({ "splitSnapshot": odd }));
        assert_eq!(candidate("split", row), Err(Stop::Poison));
    }
}

#[test]
fn the_other_candidate_facts_mark_the_row() {
    let row = json!({
        "reason": "why", "staleAt": "s", "supersededAt": "p", "updatedAt": "u", "removedAt": "r",
        "observationId": "so_2", "member": member(), "audit": { "reason": "because" },
        "catalogItemId": "ci_1", "appliedMode": "create", "approvalVersion": 3,
        "planFingerprint": "plan_1"
    });
    let run = |action: &str| candidate(action, row.clone()).unwrap();
    let marks = |sql: &'static str, second: &str, third: &str| Statement {
        sql,
        values: vec![s("mc_1"), s(second), s(third), s(AT), s("4")],
    };
    let stale = |reason: &str, at: &str| marks(STALE_SQL, reason, at);
    let review = |status: &str, reason: &str| marks(REVIEW_SQL, status, reason);
    assert_eq!(run("marked-stale"), [stale("why", "s")]);
    let superseded = run("superseded");
    assert_eq!(superseded[0].sql, DELETE_MEMBERS_SQL);
    assert_eq!(superseded[1..], [stale("why", "p")]);
    let added = run("observation-added");
    assert_eq!(added[0].sql, MEMBER_SQL);
    let changed = "Source Observation membership changed; refresh candidate before review.";
    assert_eq!(added[1..], [stale(changed, "u")]);
    let removed = run("observation-removed");
    assert_eq!(removed[0].sql, DELETE_MEMBER_SQL);
    assert_eq!(removed[0].values, [s("mc_1"), s("so_2")]);
    let changed = "Source Observation membership changed: why";
    assert_eq!(removed[1..], [stale(changed, "r")]);
    let accepted = "Candidate accepted for Catalog promotion planning: because";
    assert_eq!(run("promoted"), [review("promoted", accepted)]);
    let ignored = "Candidate ignored: because";
    assert_eq!(run("ignored"), [review("rejected", ignored)]);
    assert_eq!(run("deferred"), [review("deferred", "because")]);
    let applied = run("promotion-applied");
    assert_eq!(sqls(&applied), [APPLIED_SQL]);
    assert_eq!(
        applied[0].values,
        [s("mc_1"), s("ci_1"), s("create"), s("3"), s("plan_1")]
    );
    // A template prints what a bind would make NULL.
    let bare = candidate("ignored", json!({ "audit": {} })).unwrap();
    assert_eq!(bare[0].values[2], s("Candidate ignored: undefined"));
    let bare = candidate("deferred", json!({ "audit": {} })).unwrap();
    assert_eq!(bare[0].values[2], None);
    assert_eq!(candidate("ignored", json!({})), Err(Stop::Poison));
    let mut other = fact("catalog.merge-candidate.marked-stale", json!({}));
    other.stream = "catalog.other-mc_1".into();
    assert_eq!(plan(&other), Err(Stop::Poison));
}

#[test]
fn only_the_groups_facts_with_an_object_payload_are_applied() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!([]))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(plan(&fact("catalog.item.created", json!([]))), Ok(None));
}

#[test]
fn a_split_observation_invalidates_the_admin_page_once() {
    let told = |kind: &str, payload: Value| invalidates(&fact(kind, payload));
    for kind in [RECORDED, CHANGED, REFRESHED] {
        assert!(told(kind, json!({})));
        for count in ["sourcePayloadChunkCount", "normalizedEvidenceChunkCount"] {
            assert!(!told(kind, json!({ count: null })));
        }
    }
    for kind in [PAYLOAD_CHUNK, EVIDENCE_CHUNK] {
        assert!(told(kind, json!({ "chunkIndex": 1, "chunkCount": 2 })));
        assert!(!told(kind, json!({ "chunkIndex": 0, "chunkCount": 2 })));
        assert!(!told(kind, json!({ "chunkIndex": "1", "chunkCount": 2 })));
    }
    let row = fact("catalog.source-observation.rejected", json!({}));
    assert!(invalidates(&row));
    let (key, patch) = invalidation(&row);
    assert_eq!(key, "source-observations:catalog.source-observation-so_1");
    assert_eq!(
        patch["topics"],
        json!(["catalog:admin:source-observations"])
    );
    assert_eq!(patch["changes"][0]["value"]["eventType"], json!(row.kind));
}
