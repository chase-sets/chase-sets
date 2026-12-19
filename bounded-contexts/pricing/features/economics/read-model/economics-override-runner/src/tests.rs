use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.economics-override-acc_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn payload(fact_name: &str, value: Value) -> Value {
    json!({
        "accountId": "acc_1",
        "scopeKey": "native-marketplace",
        "currency": "usd",
        "factName": fact_name,
        "value": value,
        "occurredAt": "2026-12-01T10:00:00Z",
    })
}

fn value(fact_name: &str, raw: Value) -> Result<Option<String>, Stop> {
    plan(&fact(SET, payload(fact_name, raw))).map(|s| s.unwrap().values[5].clone())
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:pricing:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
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

/// Pricing declares a replay-only group over the one table, with no revision
/// of its own; its handler set is the Economics override runtime's own.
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
    let runtime = include_str!("../../../api/override-runtime.ts");
    assert!(runtime.contains(
        r#"        projectionName: "pricing-economics-overrides-projection",
        handlers: buildEconomicsOverrideProjectionHandlers(deps.db),"#
    ));
}

/// The statement, binds and validation are the incumbent's text.
#[test]
fn the_statement_and_checks_are_the_incumbent_text() {
    let incumbent = include_str!("../../override-projection.ts");
    assert_eq!(incumbent.matches(&format!("`{OVERRIDE_SQL}`")).count(), 1);
    assert_eq!(incumbent.matches(".query(").count(), 1);
    for pinned in [
        "        data.accountId,\n        data.scopeKey,\n        data.currency,\n        data.factName,\n        kind === \"set\" ? \"active\" : \"cleared\",\n        kind === \"set\" ? JSON.stringify(value) : null,\n        kind === \"set\" ? occurredAt : null,\n        kind === \"cleared\" ? occurredAt : null,\n        event.streamVersion,\n        event.id,\n        event.timing.recordedAt,\n      ],",
        "if (!Number.isSafeInteger(event.streamVersion) || event.streamVersion < 1) {",
        r#"const expected = ["accountId", "currency", "factName", "occurredAt", "scopeKey", "value"].sort();"#,
        r#"if (kind === "cleared" && raw.value !== null) throw new Error("A cleared Economics override must carry null.");"#,
        r#"if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {"#,
    ] {
        assert!(incumbent.contains(pinned), "{pinned}");
    }
    let contracts = include_str!("../../../domain/contracts.ts");
    for pinned in [
        r#"if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {"#,
        "if (!Number.isFinite(Date.parse(text))) {",
        r#"if (!/^[a-z]{3}$/.test(currency)) {"#,
        r#"  if (value === "native-marketplace") return value;"#,
        r#"    requireNonEmptyString(connectionId, `${fieldName} channel connection ID`);"#,
        "  return requireIntegerInRange(value, fieldName, 0, 10_000);",
        r#"  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {"#,
        r#"      if (raw === null) return null as EconomicsFactValueMap[Name];"#,
        r#"  if (normalized !== amount) {"#,
    ] {
        assert!(contracts.contains(pinned), "{pinned}");
    }
    let names = contracts
        .split("export const economicsFactNames = [")
        .nth(1)
        .and_then(|rest| rest.split("] as const;").next())
        .unwrap();
    let listed: Vec<&str> = names
        .split(',')
        .map(|n| n.trim().trim_matches('"'))
        .filter(|n| !n.is_empty())
        .collect();
    assert_eq!(listed, FACT_NAMES);
    let money = include_str!("../../../../../../../contracts/primitives/money.ts");
    assert!(money.contains("export const MONEY_AMOUNT_MAX_CENTS = 999_999_999_999n;"));
    assert!(money.contains(r#"  return /^\d+\.\d{2}$/.test(value) && tryMoneyToCents(value) !== null && formatCents(moneyToCents(value)) === value;"#));
}

#[test]
fn a_set_and_a_clear_bind_the_state_value_times_and_source() {
    assert_eq!(
        plan(&fact(SET, payload("platformFeeRelativeBps", json!(250)))),
        Ok(Some(Statement {
            sql: OVERRIDE_SQL,
            values: vec![
                s("acc_1"),
                s("native-marketplace"),
                s("usd"),
                s("platformFeeRelativeBps"),
                s("active"),
                s("250"),
                s("2026-12-01T10:00:00Z"),
                None,
                s("4"),
                s("evt_1"),
                s(AT),
            ],
        }))
    );
    let cleared = plan(&fact(CLEARED, payload("turnaroundDays", Value::Null)))
        .unwrap()
        .unwrap();
    assert_eq!(
        cleared.values[4..8],
        [s("cleared"), None, None, s("2026-12-01T10:00:00Z")]
    );
    assert_eq!(
        plan(&fact(CLEARED, payload("turnaroundDays", json!(3)))),
        Err(Stop::Poison("value"))
    );
}

#[test]
fn fact_values_follow_parse_fact_value() {
    assert_eq!(value("shippingAllowanceBps", json!(10_000)), Ok(s("10000")));
    assert_eq!(value("costBasisCoverageBps", json!(0)), Ok(s("0")));
    for bad in [
        json!(10_001),
        json!(-1),
        json!(1.5),
        json!("5"),
        json!(null),
    ] {
        assert_eq!(
            value("platformFeeRelativeBps", bad.clone()),
            Err(Stop::Poison("value")),
            "{bad}"
        );
    }
    let usd = json!({"amount": "1.50", "currency": "usd"});
    assert_eq!(
        value("platformFeeFixedPerUnitAmount", usd.clone()),
        Ok(s(r#"{"amount":"1.50","currency":"usd"}"#))
    );
    assert_eq!(
        value("sellerHandlingCapPerUnitAmount", Value::Null),
        Ok(s("null"))
    );
    assert_eq!(
        value("sellerHandlingCapPerUnitAmount", usd.clone()),
        value("platformFeeFixedPerUnitAmount", usd)
    );
    for bad in [
        Value::Null,
        json!({"amount": "1.50", "currency": "eur"}),
        json!({"amount": "1.5", "currency": "usd"}),
        json!({"amount": "-1.50", "currency": "usd"}),
        json!({"amount": 1.5, "currency": "usd"}),
        json!({"amount": "1.50", "currency": "usd", "x": 1}),
        json!({"amount": "1.50"}),
        json!(["1.50", "usd"]),
    ] {
        assert_eq!(
            value("platformFeeFixedPerUnitAmount", bad.clone()),
            Err(Stop::Poison("value")),
            "{bad}"
        );
    }
    assert_eq!(
        value(
            "costBasisDiscountPerUnitAmount",
            json!({"amount": "-0.25", "currency": "usd"})
        ),
        Ok(s(r#"{"amount":"-0.25","currency":"usd"}"#))
    );
    for bad in ["-0.00", "+1.00", "01.00", " 1.00"] {
        assert_eq!(
            value(
                "costBasisDiscountPerUnitAmount",
                json!({"amount": bad, "currency": "usd"})
            ),
            Err(Stop::Poison("value")),
            "{bad}"
        );
    }
    assert_eq!(value("turnaroundDays", json!(2.5)), Ok(s("2.5")));
    assert_eq!(
        value("turnaroundDays", json!(-0.5)),
        Err(Stop::Poison("value"))
    );
    assert_eq!(value("dailyReturnHurdle", json!(-1e21)), Ok(s("-1e+21")));
    assert_eq!(
        value("dailyReturnHurdle", json!(true)),
        Err(Stop::Poison("value"))
    );
}

#[test]
fn canonical_money_matches_format_cents() {
    for ok in ["0.00", "0.01", "10.00", "9999999999.99"] {
        assert!(canonical_money(ok, false), "{ok}");
        assert!(canonical_money(ok, true), "{ok}");
    }
    for bad in [
        "",
        "1",
        "1.",
        ".50",
        "1.5",
        "1.500",
        "00.00",
        "01.00",
        "10000000000.00",
        "1e2",
        "1,00",
        "-1.00",
    ] {
        assert!(!canonical_money(bad, false), "{bad}");
    }
    assert!(canonical_money("-9999999999.99", true));
    for bad in ["-0.00", "--1.00", "-01.00", "-10000000000.00", "-"] {
        assert!(!canonical_money(bad, true), "{bad}");
    }
}

/// V8's Date.parse, measured: any day 01-31, hour 24 only at exact midnight,
/// offsets to 23:59.
#[test]
fn instants_follow_the_pattern_and_date_parse() {
    for ok in [
        "2026-02-30T00:00:00Z",
        "0000-01-01T00:00:00Z",
        "2026-01-01T24:00:00Z",
        "2026-01-01T24:00:00.000000000+01:00",
        "2026-01-01T00:00:00.123456789-23:59",
        "2026-01-01T00:00:00-00:00",
    ] {
        assert!(rfc3339_instant(ok), "{ok}");
    }
    for bad in [
        "2026-13-01T00:00:00Z",
        "2026-00-10T00:00:00Z",
        "2026-01-00T00:00:00Z",
        "2026-01-32T00:00:00Z",
        "2026-01-01T24:00:01Z",
        "2026-01-01T24:00:00.1Z",
        "2026-01-01T23:60:00Z",
        "2026-01-01T23:59:60Z",
        "2026-01-01T00:00:00+24:00",
        "2026-01-01T00:00:00+23:60",
        "2026-01-01T00:00:00.1234567890Z",
        "2026-01-01T00:00:00",
        "2026-01-01 00:00:00Z",
        "2026-01-01T00:00:00z",
        "2026-01-01T00:00:00Z\n",
        "2026-01-01T00:00Z",
        "2026-01-01T00:00:00.Z",
        "+2026-01-01T00:00:00Z",
    ] {
        assert!(!rfc3339_instant(bad), "{bad}");
    }
}

#[test]
fn the_payload_shape_and_members_poison() {
    let mut extra = payload("turnaroundDays", json!(1));
    extra["note"] = json!("x");
    assert_eq!(plan(&fact(SET, extra)), Err(Stop::Poison("shape")));
    let mut missing = payload("turnaroundDays", json!(1));
    missing.as_object_mut().unwrap().remove("value");
    assert_eq!(plan(&fact(SET, missing)), Err(Stop::Poison("shape")));
    for (key, bad, stop) in [
        ("accountId", json!(" acc_1"), "accountId"),
        ("accountId", json!(""), "accountId"),
        ("scopeKey", json!("channel-connection:"), "scopeKey"),
        ("scopeKey", json!("channel-connection: c1"), "scopeKey"),
        ("scopeKey", json!("marketplace"), "scopeKey"),
        ("currency", json!("USD"), "currency"),
        ("factName", json!("unknownFact"), "factName"),
        ("occurredAt", json!("2026-12-01"), "occurredAt"),
    ] {
        let mut p = payload("turnaroundDays", json!(1));
        p[key] = bad.clone();
        assert_eq!(plan(&fact(SET, p)), Err(Stop::Poison(stop)), "{key} {bad}");
    }
    let mut channel = payload("turnaroundDays", json!(1));
    channel["scopeKey"] = json!("channel-connection:conn_1");
    assert_eq!(
        plan(&fact(SET, channel)).unwrap().unwrap().values[1],
        s("channel-connection:conn_1")
    );
}

#[test]
fn a_stream_version_below_one_poisons() {
    let mut row = fact(SET, payload("turnaroundDays", json!(1)));
    row.version = 0;
    assert_eq!(plan(&row), Err(Stop::Poison("streamVersion")));
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact(
            "pricing.economics-fact-override-viewed",
            json!("text")
        )),
        Ok(None)
    );
}
