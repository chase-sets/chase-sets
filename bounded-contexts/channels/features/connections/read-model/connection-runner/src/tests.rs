use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "channels.connection-chn_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-02T03:04:05.678Z".into(),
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

fn connected() -> Value {
    json!({
        "connectionId": "chn_1",
        "accountId": "acc_1",
        "providerKey": "tcgplayer",
        "environment": "production",
        "createdAt": AT,
    })
}

fn activated() -> Value {
    json!({
        "connectionId": "chn_1",
        "credentialReference": "ref_1",
        "bindings": [{"storageLocationId": "loc_1", "revision": 3}],
    })
}

/// The payload with one member replaced, or removed for `None`.
fn with(mut payload: Value, name: &str, value: Option<Value>) -> Value {
    let data = payload.as_object_mut().unwrap();
    match value {
        Some(value) => data.insert(name.into(), value),
        None => data.remove(name),
    };
    payload
}

#[track_caller]
fn refused(kind: &str, payload: Value) {
    assert_eq!(
        plan(&fact(kind, payload.clone())),
        Err(Stop::Poison),
        "{kind} {payload}"
    );
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:channels:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:channels.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Channels' worker graph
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
fn the_context_declares_the_reset_and_table() {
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
    // An undeclared revision is 1.
    assert_eq!(groups[0].get("projectionRevision"), None);
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    createProjectionHandlerSet({
      projectionName: "channel-connection-projection",
      handlers: buildChannelConnectionProjectionHandlers(deps.db),
    }),"#
    ));
}

/// Every statement with its binds is the incumbent text this crate ports, in
/// its order, so a change to any of them fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    let pinned = [
        (
            CONNECTED_SQL,
            r#"        [
          event.data.connectionId,
          event.data.accountId,
          event.data.providerKey,
          event.data.environment,
          event.data.createdAt,
          transport.timing.recordedAt,
          transport.streamVersion,
        ],"#,
        ),
        (
            ACTIVATED_SQL,
            r#"        [
          event.data.connectionId,
          event.data.credentialReference,
          JSON.stringify(event.data.bindings),
          transport.timing.recordedAt,
          transport.streamVersion,
        ],"#,
        ),
        (
            DISCONNECTED_SQL,
            "        [event.data.connectionId, transport.timing.recordedAt, transport.streamVersion],",
        ),
        (
            STATUS_SQL,
            "    [connectionId, status, recordedAt, streamVersion],",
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
    assert_eq!(incumbent.matches(".query(").count(), pinned.len());
    for (kind, status) in [("paused", "paused"), ("resumed", "active")] {
        assert!(incumbent.contains(&format!(
            r#"      if (event.type !== "channels.connection.{kind}") return;
      await updateStatus(db, event.data.connectionId, "{status}", transport.timing.recordedAt, transport.streamVersion);"#
        )));
    }
    assert_eq!(
        incumbent
            .matches("const event = decode(transport);\n")
            .count(),
        EVENT_TYPES.len()
    );
    assert!(incumbent.contains(
        "  return channelConnectionEventCodec.decode({ eventType: transport.type, payload: transport.data });"
    ));
}

/// The codec and the rules it calls, so a new or changed rule fails here.
#[test]
fn the_decoder_is_the_incumbent_text() {
    let codec = include_str!("../../../domain/codec.ts");
    for text in [
        r#"        ["connectionId", "accountId", "providerKey", "environment", "createdAt"],"#,
        r#"      assertOpaqueId(stored.payload.connectionId, "connectionId");
      assertOpaqueId(stored.payload.accountId, "accountId");
      assertProviderKey(stored.payload.providerKey);
      const environment = stored.payload.environment;
      assertChannelEnvironment(environment);
      assertRfc3339Instant(stored.payload.createdAt, "createdAt");"#,
        r#"      assertClosedRecord(stored.payload, ["connectionId", "credentialReference", "bindings"], "activated event");
      assertOpaqueId(stored.payload.connectionId, "connectionId");
      if (stored.payload.credentialReference !== null) assertCredentialReference(stored.payload.credentialReference);
      assertBindingsShape(stored.payload.bindings);
      if (stored.payload.bindings.length === 0) invalidEvent("bindings");"#,
        r#"      assertClosedRecord(stored.payload, ["connectionId"], `${stored.eventType} event`);
      assertOpaqueId(stored.payload.connectionId, "connectionId");"#,
    ] {
        assert!(codec.contains(text), "{text}");
    }
    let validation = include_str!("../../../domain/validation.ts");
    for text in [
        r#"const LOWER_KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;"#,
        r#"const RFC_3339_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;"#,
        r#"const C0_CONTROL = /[\u0000-\u001f\u007f]/;"#,
        r#"  /(?:password|passwd|secret|bearer|authorization|private[-_]?key|access[-_]?token|refresh[-_]?token|api[-_]?key)/i;"#,
        r#"  if (typeof value !== "string" || value.length === 0 || scalarLength(value) > 128 || !isScalarString(value)) {"#,
        r#"    scalarLength(value) < 1 ||
    scalarLength(value) > 64 ||
    !isScalarString(value) ||
    !LOWER_KEBAB.test(value)
"#,
        r#"  if (typeof value !== "string" || !RFC_3339_WITH_ZONE.test(value) || Number.isNaN(Date.parse(value))) {"#,
        r#"    value.trim() !== value ||
    scalarLength(value) < 1 ||
    scalarLength(value) > 512 ||
    !isScalarString(value) ||
    C0_CONTROL.test(value) ||
    SENSITIVE_REFERENCE.test(value)
"#,
        r#"  if (!Number.isSafeInteger(value) || Number(value) < 0)"#,
        r#"  if (value.length > 200) invalid("bindings may contain at most 200 entries.");"#,
        r#"    assertClosedRecord(member, ["storageLocationId", "revision"], "binding");
    assertOpaqueId(member.storageLocationId, "storageLocationId");
    assertSafeInteger(member.revision, "binding revision");
    if (ids.has(member.storageLocationId)) invalid("bindings must have unique storageLocationId values.");"#,
    ] {
        assert!(validation.contains(text), "{text}");
    }
    assert!(
        include_str!("../../../domain/contracts.ts")
            .contains(r#"export const channelEnvironments = ["sandbox", "production"] as const;"#)
    );
}

#[test]
fn a_connection_binds_its_identity() {
    assert_eq!(
        planned(CONNECTED, connected()),
        Statement {
            sql: CONNECTED_SQL,
            values: vec![
                s("chn_1"),
                s("acc_1"),
                s("tcgplayer"),
                s("production"),
                s(AT),
                s("2026-12-02T03:04:05.678Z"),
                s("4"),
            ],
        }
    );
}

#[test]
fn an_activation_binds_its_reference_and_bindings() {
    for (reference, bound) in [(json!("ref_1"), s("ref_1")), (Value::Null, None)] {
        assert_eq!(
            planned(
                ACTIVATED,
                with(activated(), "credentialReference", Some(reference))
            ),
            Statement {
                sql: ACTIVATED_SQL,
                values: vec![
                    s("chn_1"),
                    bound,
                    s(r#"[{"revision":3,"storageLocationId":"loc_1"}]"#),
                    s("2026-12-02T03:04:05.678Z"),
                    s("4"),
                ],
            }
        );
    }
}

#[test]
fn a_status_change_binds_its_status() {
    let id = || json!({"connectionId": "chn_1"});
    let at = || s("2026-12-02T03:04:05.678Z");
    for (kind, status) in [(PAUSED, "paused"), (RESUMED, "active")] {
        assert_eq!(
            planned(kind, id()),
            Statement {
                sql: STATUS_SQL,
                values: vec![s("chn_1"), s(status), at(), s("4")],
            }
        );
    }
    assert_eq!(
        planned(DISCONNECTED, id()),
        Statement {
            sql: DISCONNECTED_SQL,
            values: vec![s("chn_1"), at(), s("4")],
        }
    );
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        let payload = match kind {
            CONNECTED => connected(),
            ACTIVATED => activated(),
            _ => json!({"connectionId": "chn_1"}),
        };
        let statement = planned(kind, payload);
        let highest = (1..=99)
            .rev()
            .find(|n| statement.sql.contains(&format!("${n}")))
            .unwrap();
        assert_eq!(statement.values.len(), highest, "{kind}");
    }
}

/// Every member is required, and no other is allowed.
#[test]
fn a_record_is_closed() {
    for (kind, payload) in [
        (CONNECTED, connected()),
        (ACTIVATED, activated()),
        (PAUSED, json!({"connectionId": "chn_1"})),
        (RESUMED, json!({"connectionId": "chn_1"})),
        (DISCONNECTED, json!({"connectionId": "chn_1"})),
    ] {
        assert!(plan(&fact(kind, payload.clone())).is_ok());
        for name in payload.as_object().unwrap().keys() {
            refused(kind, with(payload.clone(), name, None));
            refused(kind, with(payload.clone(), name, Some(json!(7))));
        }
        refused(kind, with(payload, "status", Some(Value::Null)));
    }
}

#[test]
fn an_id_has_1_to_128_scalars() {
    for (id, valid) in [
        (String::new(), false),
        (" ".into(), true),
        ("a".repeat(128), true),
        ("\u{1f600}".repeat(128), true),
        ("a".repeat(129), false),
    ] {
        for kind in [PAUSED, DISCONNECTED] {
            assert_eq!(
                plan(&fact(kind, json!({"connectionId": id}))).is_ok(),
                valid,
                "{id}"
            );
        }
    }
    refused(CONNECTED, with(connected(), "accountId", Some(json!(""))));
}

#[test]
fn a_provider_key_is_lower_kebab() {
    for key in ["a", "ebay", "a-1-b", "0", &"a".repeat(64)] {
        assert!(provider_key(key), "{key}");
    }
    for key in [
        "",
        "-",
        "a-",
        "-a",
        "a--b",
        "A",
        "a_b",
        "a.b",
        "a\n",
        "\u{e9}",
        &"a".repeat(65),
    ] {
        assert!(!provider_key(key), "{key}");
        refused(
            CONNECTED,
            with(connected(), "providerKey", Some(json!(key))),
        );
    }
    for environment in ["", "Production", "preview"] {
        refused(
            CONNECTED,
            with(connected(), "environment", Some(json!(environment))),
        );
    }
}

#[test]
fn a_credential_reference_is_trimmed_and_not_secret_shaped() {
    for reference in [
        "ref_1",
        "a b",
        "a\u{85}",
        "api key",
        "private--key",
        "access",
        // `i` without `u` folds neither the long s nor the Kelvin sign.
        "pa\u{17f}\u{17f}word",
        "api_\u{212a}ey",
        &"\u{1f600}".repeat(512),
    ] {
        assert!(credential_reference(reference), "{reference}");
    }
    for reference in [
        "",
        " ref",
        "ref ",
        "\u{feff}ref",
        "ref\u{a0}",
        "a\u{1f}b",
        "a\u{7f}b",
        "a\nb",
        "my-PassWord",
        "passwd1",
        "SECRETS",
        "bearer",
        "authorization",
        "privatekey",
        "PRIVATE_key",
        "access-token",
        "refreshToken",
        "x-api-key",
        &"a".repeat(513),
    ] {
        assert!(!credential_reference(reference), "{reference}");
        refused(
            ACTIVATED,
            with(activated(), "credentialReference", Some(json!(reference))),
        );
    }
}

#[test]
fn bindings_are_1_to_200_unique_revisions() {
    let binding = |id: &str, revision: &str| {
        serde_json::from_str::<Value>(&format!(
            r#"{{"storageLocationId":"{id}","revision":{revision}}}"#
        ))
        .unwrap()
    };
    let many =
        |n: usize| -> Vec<Value> { (0..n).map(|i| binding(&format!("loc_{i}"), "0")).collect() };
    for bindings in [
        many(1),
        many(200),
        vec![binding("a", "9007199254740991"), binding("b", "2.0")],
    ] {
        assert!(bindings_shape(&bindings).is_some(), "{bindings:?}");
    }
    assert_eq!(
        planned(
            ACTIVATED,
            with(activated(), "bindings", Some(json!([binding("b", "2.0")])))
        )
        .values[2],
        s(r#"[{"revision":2,"storageLocationId":"b"}]"#)
    );
    for bindings in [
        json!([]),
        json!(many(201)),
        json!([binding("a", "1"), binding("a", "2")]),
        json!([binding("a", "-1")]),
        json!([binding("a", "1.5")]),
        json!([binding("a", "9007199254740992")]),
        json!([binding("a", "\"1\"")]),
        json!([binding("", "1")]),
        json!([{"storageLocationId": "a"}]),
        json!([{"revision": 1}]),
        json!([{"storageLocationId": "a", "revision": 1, "name": null}]),
        json!([null]),
        json!([["a", 1]]),
        json!({"storageLocationId": "a", "revision": 1}),
        Value::Null,
    ] {
        refused(ACTIVATED, with(activated(), "bindings", Some(bindings)));
    }
}

/// Checked against Node 24's `Date.parse` over 9,185,400 texts the pattern
/// accepts; these are its edges. The parity test compares a sample.
#[test]
fn an_instant_is_what_the_pattern_and_v8_accept() {
    for text in [
        AT,
        "2026-12-01T00:00:00Z",
        "0000-01-01T00:00:00Z",
        "9999-12-31T23:59:59.999999999999Z",
        "2026-02-31T10:00:00-05:30",
        "2026-01-01T10:00:00+23:59",
        "2026-01-01T24:00:00Z",
        "2026-01-01T24:00:00.0000000000Z",
    ] {
        assert!(is_instant(text), "{text}");
    }
    for text in [
        "",
        "2026-12-01",
        "2026-12-01T00:00:00",
        "2026-12-01 00:00:00Z",
        "2026-12-01t00:00:00z",
        "2026-12-01T00:00Z",
        "2026-12-01T00:00:00.Z",
        "2026-12-01T00:00:00,5Z",
        "2026-12-01T00:00:00Z ",
        "2026-12-01T00:00:00Z\n",
        "2026-12-01T00:00:00+0000",
        "2026-12-01T00:00:00+00",
        "+02026-12-01T00:00:00Z",
        "2026-1-01T00:00:00Z",
        "2026-12-0\u{661}T00:00:00Z",
        "\u{1f600}\u{1f600}\u{1f600}T00:00:00Z",
        "2026-00-01T00:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-01-00T00:00:00Z",
        "2026-01-32T00:00:00Z",
        "2026-01-01T25:00:00Z",
        "2026-01-01T24:00:01Z",
        "2026-01-01T24:01:00Z",
        "2026-01-01T24:00:00.0000000001Z",
        "2026-01-01T00:60:00Z",
        "2026-01-01T00:00:60Z",
        "2026-01-01T00:00:00+24:00",
        "2026-01-01T00:00:00+05:60",
    ] {
        assert!(!is_instant(text), "{text}");
        refused(CONNECTED, with(connected(), "createdAt", Some(json!(text))));
    }
}

#[test]
fn other_types_are_passed_over() {
    for kind in ["channels.connection.renamed", "channels.unhandled"] {
        assert_eq!(plan(&fact(kind, json!(3))), Ok(None));
    }
}

/// A payload that is not an object stalls; the incumbent's page read refuses it.
#[test]
fn a_payload_that_is_not_an_object_stops() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
}
