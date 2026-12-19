use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.market-price-estimate-prd_1".into(),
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
        "catalogItemId": "cat_1",
        "productId": "prd_1",
        "estimateVersion": "3",
        "window": {"startedAt": "2026-11-01T00:00:00Z", "endedAt": "2026-12-01T00:00:00Z"},
        "amount": "12.50",
        "currencyCode": "usd",
        "band": {"lowAmount": "10.00", "highAmount": "15.00"},
        "confidence": "medium",
        "inputs": {"platformVerifiedTradeCount": 2, "platformTradeCount": 5, "externalCompCount": 0},
        "previousAmount": null,
        "estimatedAt": "2026-12-01T00:00:00Z",
        "freshUntil": "2026-12-08T00:00:00Z",
        "disclosure": "public",
    })
}

fn with(member: &str, value: Value) -> Value {
    let mut p = payload();
    p[member] = value;
    p
}

fn without(member: &str) -> Value {
    let mut p = payload();
    p.as_object_mut().unwrap().remove(member);
    p
}

fn values(payload: Value) -> Result<Vec<Option<String>>, Stop> {
    plan(&fact(ESTIMATED, payload)).map(|s| s.unwrap().values)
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
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Pricing declares no group for the projection, so the runtime builds its
/// local one: revision 1, Pricing as source, no owned tables and no reset
/// strategy. The handler set is the market estimates runtime's own.
#[test]
fn the_context_declares_no_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert_eq!(
        runtime
            .matches(
                r#"        projectionName: "pricing-market-price-estimate-projection",
        handlers: buildPricingMarketEstimateProjectionHandlers(deps.db),"#
            )
            .count(),
        1
    );
}

/// The statement and binds are the incumbent's text.
#[test]
fn the_statement_and_binds_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(incumbent.matches(&format!("`{ESTIMATE_SQL}`")).count(), 1);
    assert_eq!(incumbent.matches(".query(").count(), 1);
    assert_eq!(
        incumbent
            .matches("[marketPriceEstimatedEventType]: async")
            .count(),
        1
    );
    assert!(incumbent.contains(
        "        [\n          data.catalogItemId,\n          data.productId,\n          Number(data.estimateVersion),\n          data.window.startedAt,\n          data.window.endedAt,\n          data.amount,\n          data.currencyCode,\n          data.band?.lowAmount ?? null,\n          data.band?.highAmount ?? null,\n          data.confidence,\n          data.inputs.platformVerifiedTradeCount,\n          data.inputs.platformTradeCount,\n          data.inputs.externalCompCount,\n          data.previousAmount,\n          data.estimatedAt,\n          data.freshUntil,\n          data.disclosure,\n        ],"
    ));
    assert!(incumbent.contains("const data = event.data as MarketPriceEstimatedEvent[\"data\"];"));
    let domain = include_str!("../../../domain/domain.ts");
    assert!(domain.contains(&format!(
        "export const marketPriceEstimatedEventType = \"{ESTIMATED}\" as const;"
    )));
}

#[test]
fn an_estimate_binds_its_members_in_order() {
    assert_eq!(
        values(payload()),
        Ok(vec![
            s("cat_1"),
            s("prd_1"),
            s("3"),
            s("2026-11-01T00:00:00Z"),
            s("2026-12-01T00:00:00Z"),
            s("12.50"),
            s("usd"),
            s("10.00"),
            s("15.00"),
            s("medium"),
            s("2"),
            s("5"),
            s("0"),
            None,
            s("2026-12-01T00:00:00Z"),
            s("2026-12-08T00:00:00Z"),
            s("public"),
        ])
    );
    let statement = plan(&fact(ESTIMATED, payload())).unwrap().unwrap();
    assert_eq!(statement.sql, ESTIMATE_SQL);
    assert_eq!(
        plan(&fact("pricing.market-price.viewed", payload())),
        Ok(None)
    );
}

/// `Number(data.estimateVersion)` through `String`, as JavaScript converts.
#[test]
fn the_version_is_javascript_number_text() {
    for (raw, expected) in [
        (json!("3"), "3"),
        (json!(" 0x10 "), "16"),
        (json!("0b11"), "3"),
        (json!("1e21"), "1e+21"),
        (json!("-0"), "0"),
        (json!("12345678901234567890"), "12345678901234567000"),
        (json!(""), "0"),
        (json!("abc"), "NaN"),
        (json!("Infinity"), "Infinity"),
        (json!("inf"), "NaN"),
        (json!(7.5), "7.5"),
        (json!(true), "1"),
        (json!(null), "0"),
        (json!([]), "0"),
        (json!(["7"]), "7"),
        (json!([1, 2]), "NaN"),
        (json!({}), "NaN"),
    ] {
        assert_eq!(
            values(with("estimateVersion", raw.clone())).unwrap()[2],
            s(expected),
            "{raw}"
        );
    }
    assert_eq!(values(without("estimateVersion")).unwrap()[2], s("NaN"));
}

/// `data.band?.x ?? null` binds NULL for an undefined or null band or member;
/// a band that is not an object has neither member.
#[test]
fn an_absent_band_binds_null() {
    for band in [
        Some(json!(null)),
        None,
        Some(json!({})),
        Some(json!("band")),
        Some(json!(3)),
    ] {
        let v = match &band {
            Some(b) => values(with("band", b.clone())),
            None => values(without("band")),
        }
        .unwrap();
        assert_eq!((v[7].clone(), v[8].clone()), (None, None), "{band:?}");
    }
    let v = values(with("band", json!({"lowAmount": 1.5}))).unwrap();
    assert_eq!((v[7].clone(), v[8].clone()), (s("1.5"), None));
}

/// Reading a member of an undefined or null window or inputs throws, which
/// quarantines the stream; any other value reads undefined members.
#[test]
fn a_missing_window_or_inputs_throws() {
    for holder in ["window", "inputs"] {
        assert_eq!(values(with(holder, json!(null))), Err(Stop::Poison(holder)));
        assert_eq!(values(without(holder)), Err(Stop::Poison(holder)));
    }
    let v = values(with("window", json!("w"))).unwrap();
    assert_eq!((v[3].clone(), v[4].clone()), (None, None));
    let v = values(with("inputs", json!([1]))).unwrap();
    assert_eq!(v[10..13], [None, None, None]);
    // The window throws first, and a throw comes before any bind.
    let mut p = with("window", json!(null));
    p["inputs"] = json!(null);
    p["catalogItemId"] = json!(["cat_1"]);
    assert_eq!(values(p), Err(Stop::Poison("window")));
}

#[test]
fn members_bind_as_node_postgres_sends_them() {
    let v = values(with("amount", json!(12.5))).unwrap();
    assert_eq!(v[5], s("12.5"));
    let v = values(with("confidence", json!(false))).unwrap();
    assert_eq!(v[9], s("false"));
    assert_eq!(values(without("previousAmount")).unwrap()[13], None);
    assert_eq!(
        values(with("productId", json!(["prd_1"]))),
        Err(Stop::Bind("productId"))
    );
    assert_eq!(
        values(with(
            "window",
            json!({"startedAt": {"at": 1}, "endedAt": AT})
        )),
        Err(Stop::Bind("window.startedAt"))
    );
    assert_eq!(
        values(with("inputs", json!({"platformVerifiedTradeCount": [1]}))),
        Err(Stop::Bind("inputs.platformVerifiedTradeCount"))
    );
    assert_eq!(plan(&fact(ESTIMATED, json!([1]))), Err(Stop::Data));
    assert_eq!(plan(&fact(ESTIMATED, json!("data"))), Err(Stop::Data));
}
