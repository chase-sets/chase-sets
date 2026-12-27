use crate::plan::{INSERT_HISTORY, REVISE_DOCUMENT, UPSERT_DOCUMENT, stringify};
use crate::{Bind, CONTEXTS, EVENT_TYPES, PROJECTION, Refusal, plan, plan_document};
use chase_sets_projection_runner::{Cascades, Fact};
use serde_json::{Value, json};

macro_rules! contract {
    ($name:literal) => {
        (
            $name,
            include_str!(concat!(
                "../../../../bounded-contexts/",
                $name,
                "/tests/worker-graph.contract.json"
            )),
        )
    };
}

const CONTRACTS: [(&str, &str); 10] = [
    contract!("channels"),
    contract!("customer-feedback"),
    contract!("discovery"),
    contract!("identity"),
    contract!("marketplace"),
    contract!("ordering"),
    contract!("payments"),
    contract!("platform-operations"),
    contract!("public-presence"),
    contract!("settlement"),
];

fn subscription(contract: &Value) -> Vec<&Value> {
    fn walk<'a>(value: &'a Value, out: &mut Vec<&'a Value>) {
        match value {
            Value::Array(items) => items.iter().for_each(|v| walk(v, out)),
            Value::Object(fields) => {
                if fields.get("projectionName") == Some(&json!(PROJECTION))
                    && fields.contains_key("subscriptionName")
                {
                    out.push(value);
                }
                fields.values().for_each(|v| walk(v, out));
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(contract, &mut out);
    out
}

/// Every context whose worker graph runs this projection is either ported
/// here or excluded for a stated reason, so a new adopter is not missed.
#[test]
fn every_adopting_context_is_ported_or_excluded() {
    let contexts =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../bounded-contexts");
    let mut adopters = Vec::new();
    for entry in std::fs::read_dir(&contexts).unwrap() {
        let dir = entry.unwrap().path();
        let Ok(text) = std::fs::read_to_string(dir.join("tests/worker-graph.contract.json")) else {
            continue;
        };
        let contract: Value = serde_json::from_str(&text).unwrap();
        if !subscription(&contract).is_empty() {
            adopters.push(dir.file_name().unwrap().to_string_lossy().into_owned());
        }
    }
    adopters.sort();
    let mut expected: Vec<String> = CONTEXTS.iter().map(|(name, _)| name.to_string()).collect();
    // Commercial Terms: its group also applies agreement and schedule facts.
    // Pricing: no declared group, so no declared reset to port.
    expected.extend(["commercial-terms".into(), "pricing".into()]);
    expected.sort();
    assert_eq!(adopters, expected);
}

/// The native reset is replay alone, as each context declares it.
#[test]
fn each_context_declares_a_replay_only_group() {
    let contexts =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../bounded-contexts");
    for (name, _) in CONTEXTS {
        let text = std::fs::read_to_string(contexts.join(name).join("context.json")).unwrap();
        let manifest: Value = serde_json::from_str(&text).unwrap();
        let groups: Vec<&Value> = manifest["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(groups.len(), 1, "{name}");
        assert_eq!(groups[0]["resetStrategy"], json!("replay-only"), "{name}");
        assert_eq!(groups[0]["sourceContextNames"], json!([name]), "{name}");
        let revision = &groups[0]["projectionRevision"];
        assert!(revision.is_null() || *revision == json!(1), "{name}");
    }
}

#[test]
fn each_context_replays_its_incumbent_subscription() {
    assert_eq!(CONTEXTS.len(), CONTRACTS.len());
    for ((name, replay), (contract_name, text)) in CONTEXTS.iter().zip(CONTRACTS) {
        assert_eq!(*name, contract_name);
        assert!(replay.valid(), "{name}");
        let contract: Value = serde_json::from_str(text).unwrap();
        let found = subscription(&contract);
        assert_eq!(found.len(), 1, "{name}");
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(replay.subscription), "{name}");
        assert_eq!(s["sourceContextName"], json!(replay.source), "{name}");
        assert_eq!(s["targetContextName"], json!(replay.target), "{name}");
        assert_eq!(s["subscriptionVersion"], json!(replay.version), "{name}");
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint), "{name}");
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"), "{name}");
        assert_eq!(s["checkpointBatchSize"], json!(100), "{name}");
        assert_eq!(replay.checkpoint_stride.get(), 100);
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{name} {unset}");
        }
        assert_eq!(s["inlineApply"], json!(false), "{name}");
        assert_eq!(s["eventTypes"], json!(EVENT_TYPES), "{name}");
        assert_eq!(replay.event_types, EVENT_TYPES);
        assert_eq!(
            s["streamPrefixes"],
            json!(["platform-policy.document-"]),
            "{name}"
        );
        assert_eq!(
            s["handlers"].as_object().map(|h| h.len()),
            Some(2),
            "{name}"
        );
    }
}

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "platform-policy.document-doc_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-01-02T03:04:05.006Z".into(),
        occurred_at: "2026-01-02T03:04:05.006Z".into(),
        trace_id: None,
    }
}

fn created() -> Value {
    json!({
        "documentId": "doc_1",
        "policyKey": "discovery.example",
        "contextName": "discovery",
        "schemaSummary": "example",
        "status": "active",
        "value": {"limit": 1.0, "names": ["a"]},
        "effectiveFrom": "2026-01-01T00:00:00.000Z",
        "effectiveUntil": null,
        "actorUserId": "usr_1"
    })
}

#[test]
fn a_created_fact_upserts_the_document_then_its_history() {
    let f = fact("platform-policy.document.created", created());
    let planned = plan(&f).unwrap().unwrap();
    assert_eq!(planned.len(), 2);
    assert_eq!(planned[0].sql, UPSERT_DOCUMENT);
    assert_eq!(
        planned[0].values,
        vec![
            Bind::Text("doc_1"),
            Bind::Text("discovery.example"),
            Bind::Text("discovery"),
            Bind::Text("example"),
            Bind::Text("active"),
            Bind::Json(r#"{"limit":1,"names":["a"]}"#.into()),
            Bind::Text("2026-01-01T00:00:00.000Z"),
            Bind::Null,
            Bind::Text("2026-01-02T03:04:05.006Z"),
            Bind::Version(3),
        ]
    );
    assert_eq!(planned[1].sql, INSERT_HISTORY);
    assert_eq!(
        planned[1].values,
        vec![
            Bind::Text("doc_1"),
            Bind::Text("discovery.example"),
            Bind::Text("evt_1"),
            Bind::Text("created"),
            Bind::Text("usr_1"),
            Bind::Text("active"),
            Bind::Json(r#"{"limit":1,"names":["a"]}"#.into()),
            Bind::Text("2026-01-01T00:00:00.000Z"),
            Bind::Null,
            Bind::Text("2026-01-02T03:04:05.006Z"),
        ]
    );
}

#[test]
fn a_revised_fact_updates_by_version_then_records_history() {
    let mut payload = created();
    payload["effectiveUntil"] = json!("2027-01-01T00:00:00.000Z");
    let f = fact("platform-policy.document.revised", payload);
    let planned = plan(&f).unwrap().unwrap();
    assert_eq!(planned[0].sql, REVISE_DOCUMENT);
    assert_eq!(
        planned[0].values,
        vec![
            Bind::Text("doc_1"),
            Bind::Text("active"),
            Bind::Json(r#"{"limit":1,"names":["a"]}"#.into()),
            Bind::Text("2026-01-01T00:00:00.000Z"),
            Bind::Text("2027-01-01T00:00:00.000Z"),
            Bind::Text("2026-01-02T03:04:05.006Z"),
            Bind::Version(3),
        ]
    );
    assert_eq!(planned[1].values[3], Bind::Text("revised"));
}

#[test]
fn absent_and_null_fields_bind_null_as_node_postgres_does() {
    let mut payload = created();
    let fields = payload.as_object_mut().unwrap();
    fields.remove("value");
    fields.remove("schemaSummary");
    fields.insert("effectiveFrom".into(), Value::Null);
    let f = fact("platform-policy.document.created", payload);
    let planned = plan(&f).unwrap().unwrap();
    assert_eq!(planned[0].values[3], Bind::Null);
    assert_eq!(planned[0].values[5], Bind::Null);
    assert_eq!(planned[0].values[6], Bind::Null);
    // A JSON null value is the JSONB null, not SQL NULL.
    let mut payload = created();
    payload["value"] = Value::Null;
    let f = fact("platform-policy.document.created", payload);
    assert_eq!(
        plan(&f).unwrap().unwrap()[0].values[5],
        Bind::Json("null".into())
    );
}

#[test]
fn refuses_what_the_incumbent_binds_differently_or_reads_elsewhere() {
    let refused = |kind: &str, payload: Value| plan(&fact(kind, payload)).err();
    let c = "platform-policy.document.created";
    let mut numeric = created();
    numeric["effectiveFrom"] = json!(20260101);
    assert_eq!(refused(c, numeric), Some(Refusal::Field("effectiveFrom")));
    let mut boolean = created();
    boolean["status"] = json!(true);
    assert_eq!(refused(c, boolean), Some(Refusal::Field("status")));
    for actor in [None, Some(Value::Null)] {
        let mut payload = created();
        match actor {
            None => payload.as_object_mut().unwrap().remove("actorUserId"),
            Some(v) => payload
                .as_object_mut()
                .unwrap()
                .insert("actorUserId".into(), v),
        };
        assert_eq!(refused(c, payload), Some(Refusal::Actor));
    }
    assert_eq!(refused(c, json!("text")), Some(Refusal::Payload));
    let mut foreign = fact(c, created());
    foreign.stream = "identity.account-1".into();
    assert_eq!(plan(&foreign).err(), Some(Refusal::WrongStream));
    assert_eq!(
        plan_document(&foreign),
        plan(&fact(c, created())),
        "a document is planned the same whatever its stream"
    );
    assert!(
        plan(&fact("platform-policy.document.archived", created()))
            .unwrap()
            .is_none()
    );
}

#[test]
fn stringify_matches_json_stringify_of_the_parsed_value() {
    for (input, expected) in [
        ("1.0", "1"),
        ("-0", "0"),
        ("1e21", "1e+21"),
        ("0.000001", "0.000001"),
        ("1e-7", "1e-7"),
        ("9007199254740993", "9007199254740992"),
        ("12345678901234567890", "12345678901234567000"),
        ("[1.5,true,null,\"\\u00e9\"]", "[1.5,true,null,\"é\"]"),
        ("{\"a\":{\"b\":[]}}", "{\"a\":{\"b\":[]}}"),
        // The default parser reads these one bit off; JSON.parse does not.
        ("0.9259338926496359", "0.9259338926496359"),
        (
            "[0.1,0.2,0.30000000000000004]",
            "[0.1,0.2,0.30000000000000004]",
        ),
        ("5e-324", "5e-324"),
    ] {
        let value: Value = serde_json::from_str(input).unwrap();
        assert_eq!(stringify(&value), expected, "{input}");
    }
    // Number.MAX_VALUE as jsonb renders it: 309 digits.
    let max = format!("17976931348623157{}", "0".repeat(292));
    assert_eq!(max.len(), 309);
    let value: Value = serde_json::from_str(&max).unwrap();
    assert_eq!(stringify(&value), "1.7976931348623157e+308");
}
