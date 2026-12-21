use super::*;
use serde_json::json;

const AT: &str = "2026-07-03T12:00:00.000Z";
const STREAM: &str = "catalog.reference-record-ref_expansion_paldean_fates";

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

fn expansion() -> Value {
    json!({
        "referenceRecordId": " ref_expansion_paldean_fates ",
        "typeKey": "expansion",
        "key": "paldean-fates",
        "name": { "defaultLocale": "en", "values": { "en": "Paldean Fates" } },
        "attributes": {
            "release-date": "2024-01-26",
            "official-set-code": "PAF",
            "language-editions": ["ja", "en"],
        },
        "relationships": [
            { "relationshipType": "part-of", "referenceId": "ref_series_scarlet_violet" },
            { "relationshipType": " ", "referenceId": "x" },
            "x",
        ],
    })
}

fn series_parent() -> Parent {
    Parent {
        scope_record_id: "ref_series_scarlet_violet".into(),
        product_domain: "pokemon".into(),
        scope_kind: "series".into(),
        product_line_scope_record_id: Some("ref_product_line_pokemon".into()),
        series_scope_record_id: None,
    }
}

fn projected(kind: &str, stream: &str, data: Value) -> (Snapshot, Option<&'static str>) {
    match plan(&fact(kind, stream, data)) {
        Ok(Some(Plan::Project {
            snapshot,
            lifecycle,
        })) => (snapshot, lifecycle),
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
    assert_eq!(
        contract["projectionRevisions"][PROJECTION],
        json!(REPLAY.revision)
    );
}

/// Catalog declares the group in context.json and the slice's metadata: it
/// owns the scope records, resets by truncating them, at revision 2.
#[test]
fn the_group_truncates_its_owned_table() {
    for manifest in [
        include_str!("../../../../../context.json"),
        include_str!("../../../metadata.json"),
    ] {
        let manifest: Value = serde_json::from_str(manifest).unwrap();
        let groups: Vec<&Value> = manifest["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(groups.len(), 1);
        let group = groups[0];
        assert_eq!(group["resetStrategy"], json!("truncate-owned-tables"));
        assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
        assert_eq!(group["projectionRevision"], json!(REPLAY.revision));
        assert_eq!(group["sourceContextNames"], json!(["catalog"]));
    }
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}

#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [PARENT_SQL, UPSERT_SQL, STATUS_SQL] {
        assert!(incumbent.contains(sql), "{sql}");
    }
    assert!(incumbent.contains(&format!(
        "const REFERENCE_RECORD_STREAM_PREFIX = \"{RECORD_STREAM_PREFIX}\";"
    )));
    // The dependents read keeps the incumbent's columns, filter and order,
    // reading the time as the Date node-postgres would make of it.
    for clause in [
        "SELECT reference_record_id,\n            type_key,\n            key,",
        "     FROM catalog_reference_records\n     WHERE relationships @> $1::jsonb\n     ORDER BY type_key ASC, key ASC`",
    ] {
        assert!(incumbent.contains(clause), "{clause}");
    }
    assert!(
        DEPENDENTS_SQL
            .starts_with("SELECT reference_record_id,\n            type_key,\n            key,")
    );
    assert!(DEPENDENTS_SQL.ends_with(
        "     FROM catalog_reference_records\n     WHERE relationships @> $1::jsonb\n     ORDER BY type_key ASC, key ASC"
    ));
    assert!(incumbent.contains("[JSON.stringify([{ referenceId: parentReferenceRecordId }])]"));
    assert!(incumbent.contains("row.updated_at ?? updatedAt"));
}

/// The domains, product line keys and leaf types are the contract's.
#[test]
fn the_domains_are_the_contract() {
    let contract = include_str!("../../../domain/contract.ts");
    let quoted = |items: &[&str]| {
        items
            .iter()
            .map(|i| format!("\"{i}\""))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let domains: Vec<&str> = DOMAINS.iter().map(|d| d.0).collect();
    assert!(contract.contains(&format!(
        "export const catalogScopeProductDomains = [{}] as const;",
        quoted(&domains)
    )));
    assert!(contract.contains(&format!(
        "export const catalogScopeRecordKinds = [{}] as const;",
        quoted(&SCOPE_KINDS)
    )));
    for (domain, line, leaf) in DOMAINS {
        let key = if domain.contains('-') {
            format!("\"{domain}\": {{")
        } else {
            format!("{domain}: {{")
        };
        let block = &contract[contract.find(&key).unwrap()..];
        let block = &block[..block.find("},").unwrap()];
        assert!(
            block.contains(&format!("productDomain: \"{domain}\",")),
            "{domain}"
        );
        assert!(
            block.contains(&format!("productLineReferenceRecordKey: \"{line}\",")),
            "{domain}"
        );
        assert!(
            block.contains(&format!("leafReferenceTypeKey: \"{leaf}\",")),
            "{domain}"
        );
    }
    assert!(contract.contains(r#"const canonical = normalized === "mtg" ? "magic" : normalized;"#));
}

#[test]
fn a_creation_projects_a_draft_snapshot() {
    let (snapshot, lifecycle) = projected(CREATED, STREAM, expansion());
    assert_eq!(lifecycle, Some("draft"));
    assert_eq!(snapshot.id, "ref_expansion_paldean_fates");
    assert_eq!(snapshot.type_key, "expansion");
    assert_eq!(
        snapshot.relationships,
        [Relationship {
            relationship_type: "part-of".into(),
            reference_id: "ref_series_scarlet_violet".into(),
        }]
    );
    // A name of another shape is the empty string; attributes and
    // relationships of another shape are empty.
    let (other, _) = projected(
        CREATED,
        "elsewhere",
        json!({ "name": ["x"], "attributes": [1], "relationships": { "a": 1 }, "typeKey": 3 }),
    );
    assert_eq!(other.name, json!(""));
    assert!(other.attributes.is_empty() && other.relationships.is_empty());
    assert_eq!((other.id.as_str(), other.type_key.as_str()), ("", ""));
}

#[test]
fn a_revision_keeps_the_status_and_takes_the_stream_id() {
    let (snapshot, lifecycle) = projected(REVISED, "catalog.reference-record- r1 ", expansion());
    assert_eq!(lifecycle, None);
    assert_eq!(snapshot.id, " r1 ");
    assert_eq!(
        plan(&fact(REVISED, "catalog.reference-records-r1", expansion())),
        Err(Stop::Poison)
    );
}

#[test]
fn a_status_change_updates_by_stream_id() {
    for (kind, status) in [
        (PUBLISHED, "active"),
        (DEPRECATED, "deprecated"),
        (ARCHIVED, "archived"),
    ] {
        assert_eq!(
            plan(&fact(kind, STREAM, json!({}))),
            Ok(Some(Plan::Status([
                "ref_expansion_paldean_fates".into(),
                status.into(),
                AT.into()
            ])))
        );
        assert_eq!(plan(&fact(kind, "catalog.x", json!({}))), Err(Stop::Poison));
    }
    assert_eq!(plan(&fact(PUBLISHED, STREAM, json!([]))), Err(Stop::Data));
    assert_eq!(
        plan(&fact("catalog.reference-type.created", STREAM, json!([]))),
        Ok(None)
    );
}

/// The incumbent's own unit test: an expansion under a Pokemon series.
#[test]
fn an_expansion_takes_its_lineage_from_the_series() {
    let (snapshot, lifecycle) = projected(CREATED, STREAM, expansion());
    let parent = series_parent();
    let kind = scope_kind(&snapshot.type_key).unwrap();
    assert_eq!(
        parent_ids(&snapshot.relationships),
        ["ref_series_scarlet_violet"]
    );
    let mut values = build(&snapshot, kind, Some(&parent), lifecycle, AT)
        .unwrap()
        .unwrap();
    // Each document is written to jsonb, so its member order is immaterial.
    let relationships: Value = serde_json::from_str(values[15].take().as_deref().unwrap()).unwrap();
    assert_eq!(
        relationships,
        json!([{ "relationshipType": "part-of", "referenceId": "ref_series_scarlet_violet" }])
    );
    assert_eq!(
        values,
        [
            s("ref_expansion_paldean_fates"),
            s("pokemon"),
            s("expansion"),
            s("expansion"),
            s("ref_expansion_paldean_fates"),
            s("paldean-fates"),
            s(r#"{"defaultLocale":"en","values":{"en":"Paldean Fates"}}"#),
            s("Paldean Fates"),
            s("ref_series_scarlet_violet"),
            s("ref_product_line_pokemon"),
            s("ref_series_scarlet_violet"),
            s("2024-01-26"),
            s("PAF"),
            s(r#"["en","ja"]"#),
            Some(js::stringify(&json!({
                "release-date": "2024-01-26",
                "official-set-code": "PAF",
                "language-editions": ["ja", "en"],
            }))),
            None,
            s("draft"),
            s(AT),
        ]
    );
}

#[test]
fn a_product_line_takes_its_domain_from_its_key() {
    let line = |key: &str, attributes: Value| Snapshot {
        id: "pl".into(),
        type_key: " Product-Line ".into(),
        key: key.into(),
        name: json!("Line"),
        attributes: attributes.as_object().unwrap().clone(),
        relationships: Vec::new(),
    };
    let domain = |snapshot: &Snapshot| {
        build(snapshot, "product-line", None, None, AT)
            .unwrap()
            .map(|v| (v[1].clone().unwrap(), v[9].clone()))
    };
    assert_eq!(scope_kind(" Product-Line "), Some("product-line"));
    assert_eq!(
        domain(&line(" Magic-The-Gathering ", json!({}))),
        Some(("magic".into(), s("pl")))
    );
    // U+212A KELVIN SIGN lowercases to 'k' in JavaScript.
    assert_eq!(
        domain(&line("po\u{212A}emon-trading-card-game", json!({}))),
        Some(("pokemon".into(), s("pl")))
    );
    assert_eq!(
        domain(&line("other", json!({ "product-domain": " MTG " }))),
        Some(("magic".into(), s("pl")))
    );
    assert_eq!(domain(&line("other", json!({ "product-domain": 1 }))), None);
    assert_eq!(scope_kind("se\u{0130}ries"), None);
}

#[test]
fn a_leaf_outside_its_domain_or_without_one_is_no_scope_record() {
    let (mut snapshot, lifecycle) = projected(CREATED, STREAM, expansion());
    snapshot.type_key = "set".into();
    // A Pokemon leaf is an expansion, not a set.
    assert_eq!(
        build(&snapshot, "set", Some(&series_parent()), lifecycle, AT),
        Ok(None)
    );
    assert_eq!(build(&snapshot, "set", None, lifecycle, AT), Ok(None));
    snapshot
        .attributes
        .insert("product-domain".into(), json!("lorcana"));
    let values = build(&snapshot, "set", None, lifecycle, AT)
        .unwrap()
        .unwrap();
    assert_eq!(
        (values[1].as_deref(), values[8].as_deref()),
        (Some("lorcana"), None)
    );
    assert_eq!((values[9].as_deref(), values[10].as_deref()), (None, None));
}

#[test]
fn the_set_code_falls_back_and_missing_values_bind_null() {
    let (mut snapshot, lifecycle) = projected(CREATED, STREAM, expansion());
    snapshot.attributes = json!({ "set-code": " ", "abbreviation": " AB ", "release-date": 5 })
        .as_object()
        .unwrap()
        .clone();
    let values = build(
        &snapshot,
        "expansion",
        Some(&series_parent()),
        lifecycle,
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!((values[11].clone(), values[12].clone()), (None, s("AB")));
    assert_eq!(values[13], s("[]"));
}

/// The order node's `localeCompare` gave these under the worker's default
/// locale (measured with Node 22 and 24).
#[test]
fn language_editions_sort_as_locale_compare_does() {
    let measured = [
        "-", "--", "-a", "0", "1x", "9", "a", "A", "a-", "a-b", "a0", "ab", "b-", "de", "en", "eN",
        "En", "EN", "en-gb", "en-GB", "en-us", "es", "fr", "it", "ja", "ko", "pt", "pt-br",
        "pt-BR", "ru", "x1", "X1", "zh", "zh-hant", "zh-Hant",
    ];
    let mut reversed: Vec<Value> = measured.iter().rev().map(|s| json!(s)).collect();
    reversed.extend([json!(" en "), json!(""), json!(3), json!(null)]);
    assert_eq!(
        string_array(Some(&Value::Array(reversed))).unwrap(),
        measured
    );
    assert_eq!(
        string_array(Some(&json!(["fr", "fr", " fr "]))).unwrap(),
        ["fr"]
    );
    assert_eq!(
        string_array(Some(&json!("en"))).unwrap(),
        Vec::<String>::new()
    );
    // One entry needs no comparison; two outside the measured characters stall.
    assert_eq!(string_array(Some(&json!(["日本"]))).unwrap(), ["日本"]);
    assert_eq!(
        string_array(Some(&json!(["en", "zh_TW"]))),
        Err(Stop::Collation)
    );
    assert_eq!(locale_compare("en", "EN"), Ordering::Less);
    assert_eq!(locale_compare("en-GB", "en-gb"), Ordering::Greater);
    assert_eq!(locale_compare("a-b", "a0"), Ordering::Less);
}

#[test]
fn the_incumbents_throws_quarantine_and_unbuilt_shapes_stall() {
    let (mut snapshot, lifecycle) = projected(CREATED, STREAM, expansion());
    let parent = series_parent();
    snapshot.name = json!({ "values": { "english": "x" } });
    assert_eq!(
        build(&snapshot, "expansion", Some(&parent), lifecycle, AT),
        Err(Stop::Poison)
    );
    // The name is coerced only once the record is a scope record.
    assert_eq!(build(&snapshot, "expansion", None, lifecycle, AT), Ok(None));
    snapshot.name = json!({ "values": { "en": "x", "en-\u{17f}t": "y" } });
    assert_eq!(
        build(&snapshot, "expansion", Some(&parent), lifecycle, AT),
        Err(Stop::ForeignLocale)
    );
    // A parent domain outside the contracts throws where its leaf is read.
    let other = Parent {
        product_domain: "other".into(),
        ..parent
    };
    snapshot.name = json!("x");
    assert_eq!(
        build(&snapshot, "expansion", Some(&other), lifecycle, AT),
        Err(Stop::Poison)
    );
    snapshot.type_key = "series".into();
    assert!(
        build(&snapshot, "series", Some(&other), lifecycle, AT)
            .unwrap()
            .is_some()
    );
}

#[test]
fn a_dependent_is_read_from_its_stored_record() {
    assert_eq!(dependents_filter("ref_a"), r#"[{"referenceId":"ref_a"}]"#);
    let record = dependent(
        "ref_b".into(),
        " Set ".into(),
        "b".into(),
        " B ".into(),
        r#"{"language-editions": ["ja", "en"], "n": 1.0}"#,
        r#"[{"referenceId": " ref_a ", "relationshipType": "part-of"}, {"referenceId": "x"}]"#,
    )
    .unwrap();
    assert_eq!(record.name, json!(" B "));
    assert_eq!(
        record.relationships,
        [Relationship {
            relationship_type: "part-of".into(),
            reference_id: "ref_a".into(),
        }]
    );
    assert_eq!(
        js::stringify(&Value::Object(record.attributes.clone())),
        r#"{"language-editions":["ja","en"],"n":1}"#
    );
    assert_eq!(scope_kind(&record.type_key), Some("set"));
    assert_eq!(
        dependent("a".into(), "b".into(), "c".into(), "d".into(), "[1]", "{}")
            .map(|r| r.attributes.len()),
        Some(0)
    );
}
