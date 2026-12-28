use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.item-itm_1".into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn steps(kind: &str, data: Value) -> Vec<Step> {
    plan(&fact(kind, data), None).unwrap().unwrap()
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Run(Statement { sql, values })
}

fn lot(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Lot(Statement { sql, values })
}

fn created(extra: Value) -> Value {
    let mut data = json!({
        "itemId": "itm_1",
        "accountId": "acc_1",
        "catalogItemId": "ci_1",
        "productId": "p_1",
        "totalQuantity": 3,
        "acquisitionCostAmount": "1.25",
        "acquisitionCostCurrencyCode": "usd",
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

fn item_insert(quantity: &str) -> Step {
    run(
        ITEM_INSERT,
        vec![
            s("itm_1"),
            s("acc_1"),
            s("ci_1"),
            s("p_1"),
            s(quantity),
            s("1.25"),
            s("usd"),
            s(AT),
            s("2"),
        ],
    )
}

/// The lot's binds after the account (a creation) or from the item (an
/// adjustment): item, version, quantity, occurrence and source event.
fn lot_tail(quantity: &str, occurred: Option<(&str, &str)>) -> Vec<Option<String>> {
    let (kind, at, source) = match occurred {
        None => ("unknown", None, None),
        Some((at, source)) => ("occurred", s(at), s(source)),
    };
    vec![
        s("itm_1"),
        s("2"),
        s(quantity),
        s(kind),
        at,
        source,
        s("evt_1"),
        s(AT),
    ]
}

fn created_lot(quantity: &str, occurred: Option<(&str, &str)>) -> Step {
    let mut values = vec![s("acc_1")];
    values.extend(lot_tail(quantity, occurred));
    lot(LOT_CREATED, values)
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v3"));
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
        "../../../../../../tests/worker-graph.contract.json"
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Pricing declares a replay-only group over the four tables, with no
/// revision of its own, and composes the three handler sets this port follows.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("          \"inventory.pricing-inventory-input-projection\": () =>\n            composePricingInventoryEconomicsProjectionHandlers(services.db, {\n              ...buildPricingInventoryInputProjectionHandlers(services.db),\n              ...buildPricingOwnSaleObservationProjectionHandlers(services.db),\n            }),\n")
            .count(),
        1
    );
    // Economics wraps the creation and adjustment handlers: the input row
    // first, then the lot.
    let economics = include_str!("../../../../../economics/integrations/inventory/projection.ts");
    assert_eq!(
        economics
            .matches("      await base(event);\n      await projectInventoryAcquisitionLot(db, event, eventType);\n")
            .count(),
        1
    );
    assert_eq!(
        economics
            .matches("    \"inventory.item.created\": compose(\"inventory.item.created\"),\n    \"inventory.item.adjusted\": compose(\"inventory.item.adjusted\"),\n")
            .count(),
        1
    );
}

/// The bind list that follows a statement's text in `source`, without
/// whitespace, for each place the statement appears.
fn bind_lists(source: &str, sql: &str) -> Vec<String> {
    let quoted = format!("`{sql}`,");
    source
        .match_indices(&quoted)
        .map(|(at, _)| {
            let rest = &source[at + quoted.len()..];
            let end = rest.find(");").unwrap();
            rest[..end].chars().filter(|c| !c.is_whitespace()).collect()
        })
        .collect()
}

/// The incumbent's handlers: each statement's text and the order of its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../source-projection.ts");
    let start = source
        .find("async function markPricingInventoryHoldTerminal")
        .unwrap();
    let end = source
        .find("export function buildPricingMarketplaceInputProjectionHandlers")
        .unwrap();
    let inputs = &source[start..end];
    for (sql, binds) in [
        (
            ITEM_INSERT,
            vec![
                "[data.itemId,data.accountId,data.catalogItemId,data.productId,data.totalQuantity,data.acquisitionCostAmount??null,data.acquisitionCostCurrencyCode??null,event.timing.recordedAt,event.streamVersion,],",
            ],
        ),
        (
            ITEM_ADJUST,
            vec!["[data.itemId,data.quantityDelta,event.timing.recordedAt,event.streamVersion],"],
        ),
        (
            HOLD_INSERT,
            vec![
                "[data.holdId,data.itemId,data.accountId,data.quantity,event.timing.recordedAt,event.streamVersion],",
            ],
        ),
        (
            HOLD_TOUCH,
            vec!["[data.holdId,event.timing.recordedAt,event.streamVersion],"; 2],
        ),
        (
            HOLD_TERMINAL,
            vec![
                "[params.holdId,params.status,params.releasedAt,params.recordedAt,params.streamVersion],",
            ],
        ),
    ] {
        assert_eq!(bind_lists(inputs, sql), binds, "{sql}");
    }
    let mut keys: Vec<&str> = Vec::new();
    for l in inputs.lines() {
        if let Some(key) = l.trim().strip_prefix('"')
            && let Some((key, _)) = key.split_once("\": async (event) => {")
        {
            keys.push(key);
        }
    }
    assert_eq!(
        keys,
        [
            CREATED,
            ADJUSTED,
            HOLD_PLACED,
            HOLD_CONVERTED,
            HOLD_EXTENDED,
            HOLD_RELEASED,
            HOLD_EXPIRED,
            HOLD_CONSUMED
        ]
    );
    let inputs = inputs.split_whitespace().collect::<Vec<_>>().join(" ");
    for (status, at) in [
        ("released", "releasedAt"),
        ("expired", "expiredAt"),
        ("consumed", "consumedAt"),
    ] {
        assert_eq!(
            inputs
                .matches(&format!("status: \"{status}\", releasedAt: data.{at}, recordedAt: event.timing.recordedAt, streamVersion: event.streamVersion,"))
                .count(),
            1
        );
    }

    let own =
        include_str!("../../../../../own-sale-observations/integrations/inventory/projection.ts");
    assert_eq!(
        bind_lists(own, EXTERNAL_SALE_INSERT),
        [
            "[event.id,accountId,event.data.inventoryItemId,event.data.saleKey.providerKey,event.data.requestedQuantity,event.data.result.appliedQuantity,event.data.unitPriceAmount??null,event.data.currencyCode??null,event.data.shippingCollectedAmount??null,event.data.channelFeeAmount??null,event.data.soldAt??null,event.timing.recordedAt,],"
        ]
    );
    assert_eq!(
        bind_lists(own, OFFLINE_SALE_INSERT),
        [
            "[event.id,accountId,event.data.itemId,event.data.channel,event.data.quantity,event.data.salePriceAmount,event.timing.recordedAt,],"
        ]
    );
    assert_eq!(
        own.matches("const accountId = requireAccountId(event.data.accountId, event.type);")
            .count(),
        1
    );
    assert_eq!(
        own.matches("const accountId = requireAccountId(event.audit.forAccountId, event.type);")
            .count(),
        1
    );
    assert_eq!(
        own.matches("  if (typeof value !== \"string\" || value.trim().length === 0) {")
            .count(),
        1
    );

    let economics =
        include_str!("../../../../../economics/integrations/inventory/acquisition-projection.ts");
    assert_eq!(
        bind_lists(economics, LOT_ADJUSTED),
        [
            "[itemId,event.streamVersion,quantity,occurrence.kind,columns[0],columns[1],eventId,recordedAt],"
        ]
    );
    assert_eq!(
        bind_lists(economics, LOT_CREATED),
        [
            "[input.accountId,input.itemId,input.streamVersion,input.quantity,input.occurrence.kind,input.acquiredAt,input.occurrenceSource,input.eventId,input.recordedAt,],"
        ]
    );
    for check in [
        "  if (!outcome || outcome.binding_count !== \"1\") {",
        "  if (outcome.persisted_count !== \"1\") {",
        "  if (result.rows[0]?.persisted_count !== \"1\") {",
        "  if (raw === undefined) return { kind: \"unknown\" };",
        "  if (Date.parse(occurredAt) > Date.parse(commandAt)) {",
        "  return value > 0 ? value : null;",
    ] {
        assert_eq!(economics.matches(check).count(), 1, "{check}");
    }
}

#[test]
fn a_created_item_writes_its_input_then_its_lot() {
    assert_eq!(
        steps(CREATED, created(json!({}))),
        [item_insert("3"), created_lot("3", None)]
    );
    let occurred = json!({"acquisitionOccurrence": {
        "kind": "occurred", "occurredAt": "2026-11-30T10:00:00+02:00", "source": "seller-supplied"
    }});
    assert_eq!(
        steps(CREATED, created(occurred)),
        [
            item_insert("3"),
            created_lot("3", Some(("2026-11-30T10:00:00+02:00", "seller-supplied")))
        ]
    );
    let unknown = json!({"acquisitionOccurrence": {"kind": "unknown"}});
    assert_eq!(
        steps(CREATED, created(unknown)),
        [item_insert("3"), created_lot("3", None)]
    );
    // Absent costs bind null; a float that is an integer renders as one.
    let mut data = created(json!({"totalQuantity": 4.0}));
    data.as_object_mut()
        .unwrap()
        .remove("acquisitionCostAmount");
    data["acquisitionCostCurrencyCode"] = Value::Null;
    let Step::Run(Statement { values, .. }) = &steps(CREATED, data.clone())[0] else {
        panic!("insert");
    };
    assert_eq!(values[4..7], [s("4"), None, None]);
    assert_eq!(steps(CREATED, data)[1], created_lot("4", None));
}

#[test]
fn economics_throws_after_the_input_row() {
    for (extra, reason) in [
        (json!({"totalQuantity": 0}), "totalQuantity"),
        (json!({"totalQuantity": "3"}), "totalQuantity"),
        (json!({"totalQuantity": 1.5}), "totalQuantity"),
        (
            json!({"totalQuantity": 9_007_199_254_740_992_u64}),
            "totalQuantity",
        ),
        (json!({"accountId": " acc_1"}), "accountId"),
        (json!({"accountId": ""}), "accountId"),
        (json!({"accountId": 7}), "accountId"),
        (
            json!({"acquisitionOccurrence": null}),
            "acquisitionOccurrence",
        ),
        (
            json!({"acquisitionOccurrence": "unknown"}),
            "acquisitionOccurrence",
        ),
        (
            json!({"acquisitionOccurrence": {"kind": "unknown", "source": "x"}}),
            "acquisitionOccurrence keys",
        ),
        (
            json!({"acquisitionOccurrence": {"kind": "maybe"}}),
            "acquisitionOccurrence kind",
        ),
        (
            json!({"acquisitionOccurrence": {"kind": "occurred", "occurredAt": "2026-11-30T00:00:00Z"}}),
            "acquisitionOccurrence keys",
        ),
        (
            json!({"acquisitionOccurrence": {"kind": "occurred", "occurredAt": "2026-11-30", "source": "seller-supplied"}}),
            "instant",
        ),
        (
            json!({"acquisitionOccurrence": {"kind": "occurred", "occurredAt": "2026-12-01T00:00:00.001Z", "source": "seller-supplied"}}),
            "acquisitionOccurrence later than the command",
        ),
        (
            json!({"acquisitionOccurrence": {"kind": "occurred", "occurredAt": "2026-11-30T00:00:00Z", "source": "guess"}}),
            "acquisitionOccurrence source",
        ),
    ] {
        let planned = steps(CREATED, created(extra.clone()));
        // The input row binds the members as they are, then Economics throws.
        assert_eq!(planned.len(), 2, "{extra}");
        assert!(
            matches!(&planned[0], Step::Run(s) if s.sql == ITEM_INSERT),
            "{extra}"
        );
        assert_eq!(planned[1], Step::Throw(reason), "{extra}");
    }
    // An item id the identity check refuses: bound as is, then thrown on.
    assert_eq!(
        steps(CREATED, created(json!({"itemId": "itm_1 "})))[1],
        Step::Throw("itemId")
    );
}

#[test]
fn a_lot_requires_a_safe_integer_stream_version() {
    let data = created(json!({}));
    for (version, refused) in [
        (0, true),
        (1, false),
        (MAX_SAFE_INTEGER, false),
        (MAX_SAFE_INTEGER + 1, true),
    ] {
        let mut row = fact(CREATED, data.clone());
        row.version = version;
        let planned = plan(&row, None).unwrap().unwrap();
        assert_eq!(planned.len(), 2, "{version}");
        assert_eq!(
            planned[1] == Step::Throw("streamVersion"),
            refused,
            "{version}"
        );
    }
}

#[test]
fn an_adjustment_records_a_lot_only_when_positive() {
    let adjust = |delta: Value| json!({"itemId": "itm_1", "quantityDelta": delta});
    let row = |delta: &str| run(ITEM_ADJUST, vec![s("itm_1"), s(delta), s(AT), s("2")]);
    assert_eq!(steps(ADJUSTED, adjust(json!(-2))), [row("-2")]);
    assert_eq!(steps(ADJUSTED, adjust(json!(0))), [row("0")]);
    assert_eq!(
        steps(ADJUSTED, adjust(json!(2))),
        [row("2"), lot(LOT_ADJUSTED, lot_tail("2", None))]
    );
    assert_eq!(
        steps(ADJUSTED, adjust(json!("2"))),
        [row("2"), Step::Throw("quantityDelta")]
    );
    assert_eq!(
        steps(ADJUSTED, adjust(json!(1.5))),
        [row("1.5"), Step::Throw("quantityDelta")]
    );
    assert_eq!(
        steps(ADJUSTED, json!({"itemId": {"id": 1}, "quantityDelta": 2})),
        [Step::Stall("itemId")]
    );
}

#[test]
fn holds_follow_the_incumbent() {
    let placed = json!({"holdId": "h_1", "itemId": "itm_1", "accountId": "acc_1", "quantity": 2});
    assert_eq!(
        steps(HOLD_PLACED, placed),
        [run(
            HOLD_INSERT,
            vec![s("h_1"), s("itm_1"), s("acc_1"), s("2"), s(AT), s("2")]
        )]
    );
    for kind in [HOLD_CONVERTED, HOLD_EXTENDED] {
        assert_eq!(
            steps(kind, json!({"holdId": "h_1"})),
            [run(HOLD_TOUCH, vec![s("h_1"), s(AT), s("2")])]
        );
    }
    assert_eq!(
        steps(
            HOLD_RELEASED,
            json!({"holdId": "h_1", "releasedAt": "2026-12-02T00:00:00Z"})
        ),
        [run(
            HOLD_TERMINAL,
            vec![
                s("h_1"),
                s("released"),
                s("2026-12-02T00:00:00Z"),
                s(AT),
                s("2")
            ]
        )]
    );
    assert_eq!(
        steps(
            HOLD_EXPIRED,
            json!({"holdId": "h_1", "expiredAt": "2026-12-03T00:00:00Z", "releasedAt": "x"})
        ),
        [run(
            HOLD_TERMINAL,
            vec![
                s("h_1"),
                s("expired"),
                s("2026-12-03T00:00:00Z"),
                s(AT),
                s("2")
            ]
        )]
    );
    assert_eq!(
        steps(
            HOLD_CONSUMED,
            json!({"holdId": "h_1", "consumedAt": "2026-12-04T00:00:00Z", "releasedAt": "x"})
        ),
        [run(
            HOLD_TERMINAL,
            vec![
                s("h_1"),
                s("consumed"),
                s("2026-12-04T00:00:00Z"),
                s(AT),
                s("2")
            ]
        )]
    );
    assert_eq!(
        steps(HOLD_PLACED, json!({"holdId": ["h"]})),
        [Step::Stall("holdId")]
    );
}

#[test]
fn an_external_sale_reads_nested_members_before_binding() {
    let sale = |extra: Value| {
        let mut data = json!({
            "accountId": "acc_1",
            "inventoryItemId": "itm_1",
            "saleKey": {"providerKey": "ebay"},
            "requestedQuantity": 2,
            "result": {"appliedQuantity": 1},
            "unitPriceAmount": "4.50",
            "currencyCode": "usd",
            "soldAt": "2026-11-30T00:00:00Z",
        });
        for (key, value) in extra.as_object().unwrap() {
            data[key] = value.clone();
        }
        data
    };
    let insert = |provider: Option<String>, applied: Option<String>| {
        run(
            EXTERNAL_SALE_INSERT,
            vec![
                s("evt_1"),
                s("acc_1"),
                s("itm_1"),
                provider,
                s("2"),
                applied,
                s("4.50"),
                s("usd"),
                None,
                None,
                s("2026-11-30T00:00:00Z"),
                s(AT),
            ],
        )
    };
    assert_eq!(
        steps(EXTERNAL_SALE, sale(json!({}))),
        [insert(s("ebay"), s("1"))]
    );
    // A primitive or array parent has no member; null or absent throws.
    assert_eq!(
        steps(
            EXTERNAL_SALE,
            sale(json!({"saleKey": "ebay", "result": [1]}))
        ),
        [insert(None, None)]
    );
    for extra in [json!({"saleKey": null}), json!({"result": null})] {
        assert_eq!(
            steps(EXTERNAL_SALE, sale(extra)),
            [Step::Throw("member of null")]
        );
    }
    let mut missing = sale(json!({}));
    missing.as_object_mut().unwrap().remove("result");
    assert_eq!(
        steps(EXTERNAL_SALE, missing),
        [Step::Throw("member of null")]
    );
    for account in [json!(" \u{feff}"), json!(null), json!(3)] {
        assert_eq!(
            steps(EXTERNAL_SALE, sale(json!({"accountId": account}))),
            [Step::Throw("accountId")]
        );
    }
    // U+0085 is not JavaScript whitespace, so the account is kept.
    assert!(matches!(
        &steps(EXTERNAL_SALE, sale(json!({"accountId": "\u{85}"})))[0],
        Step::Run(_)
    ));
    // A member throw precedes a stall on an earlier member's bind.
    assert_eq!(
        steps(
            EXTERNAL_SALE,
            sale(json!({"inventoryItemId": {}, "saleKey": null}))
        ),
        [Step::Throw("member of null")]
    );
    assert_eq!(
        steps(
            EXTERNAL_SALE,
            sale(json!({"saleKey": {"providerKey": ["a"]}}))
        ),
        [Step::Stall("providerKey")]
    );
}

#[test]
fn an_offline_sale_binds_the_stored_audit_account() {
    let data =
        json!({"itemId": "itm_1", "channel": "card-show", "quantity": 1, "salePriceAmount": 3});
    let row = fact(OFFLINE_SALE, data.clone());
    assert_eq!(plan(&row, None).unwrap().unwrap(), [Step::Stall("audit")]);
    assert_eq!(
        plan(&row, Some("acc_9")).unwrap().unwrap(),
        [run(
            OFFLINE_SALE_INSERT,
            vec![
                s("evt_1"),
                s("acc_9"),
                s("itm_1"),
                s("card-show"),
                s("1"),
                s("3"),
                s(AT)
            ]
        )]
    );
    assert_eq!(
        plan(&row, Some("  ")).unwrap().unwrap(),
        [Step::Throw("forAccountId")]
    );
    let object = fact(
        OFFLINE_SALE,
        json!({"itemId": "itm_1", "channel": {"k": 1}}),
    );
    assert_eq!(
        plan(&object, Some("acc_9")).unwrap().unwrap(),
        [Step::Stall("channel")]
    );
}

#[test]
fn other_types_and_non_objects() {
    assert_eq!(
        plan(&fact("inventory.item.renamed", json!({})), None),
        Ok(None)
    );
    assert_eq!(plan(&fact(CREATED, json!([])), None), Err(NotAnObject));
    assert_eq!(
        plan(&fact(OFFLINE_SALE, json!("x")), Some("a")),
        Err(NotAnObject)
    );
}

/// `Date.parse` in Node for each accepted text.
#[test]
fn instants_match_date_parse() {
    for (text, millis) in [
        ("2026-01-01T00:00:00.0009Z", 1_767_225_600_000),
        ("2026-01-01T00:00:00.9999Z", 1_767_225_600_999),
        ("2026-01-01T00:00:00.123456789Z", 1_767_225_600_123),
        ("2026-01-01T00:00:00.05+01:30", 1_767_220_200_050),
        ("2026-01-01T00:00:00-23:59", 1_767_311_940_000),
        ("2026-01-01T00:00:00+23:59", 1_767_139_260_000),
        ("2026-01-01T00:00:00-00:00", 1_767_225_600_000),
        ("0000-01-01T00:00:00Z", -62_167_219_200_000),
        ("9999-12-31T23:59:59.999-23:59", 253_402_387_139_999),
        ("2024-02-29T00:00:00Z", 1_709_164_800_000),
    ] {
        assert_eq!(instant(Some(&json!(text))), Ok(millis), "{text}");
    }
    // Date.parse is NaN, so requireRfc3339Instant throws.
    for text in [
        "2026-13-01T00:00:00Z",
        "2026-00-01T00:00:00Z",
        "2026-01-00T00:00:00Z",
        "2026-02-32T00:00:00Z",
        "2026-01-01T25:00:00Z",
        "2026-01-01T23:60:00Z",
        "2026-01-01T23:59:60Z",
        "2026-01-01T00:00:00+24:00",
        "2026-01-01T00:00:00+00:60",
        // V8 rolls over only exactly 24:00:00.
        "2026-01-01T24:00:01Z",
        "2026-01-01T24:01:00Z",
        "2026-01-01T24:00:00.001Z",
        "2026-01-01T24:00:00.000000001Z",
        // The pattern refuses these.
        "2026-01-01T00:00:00",
        "2026-01-01T00:00:00.Z",
        "2026-01-01T00:00:00.1234567890Z",
        "2026-01-01 00:00:00Z",
        "26-01-01T00:00:00Z",
        "2026-01-01T00:00:00z",
        "2026-01-01T00:00:00+0100",
        " 2026-01-01T00:00:00Z",
        "２026-01-01T00:00:00Z",
    ] {
        assert_eq!(
            instant(Some(&json!(text))),
            Err(Step::Throw("instant")),
            "{text}"
        );
    }
    for value in [json!(null), json!(1), json!("")] {
        assert_eq!(instant(Some(&value)), Err(Step::Throw("instant")));
    }
    assert_eq!(instant(None), Err(Step::Throw("instant")));
    // V8 rolls these into the next day or month; this port stalls.
    for text in [
        "2026-02-29T00:00:00Z",
        "2026-04-31T00:00:00Z",
        "2026-01-01T24:00:00Z",
        "2026-01-01T24:00:00.000000000Z",
        "2026-01-01T24:00:00+02:00",
    ] {
        assert_eq!(
            instant(Some(&json!(text))),
            Err(Step::Stall("normalized instant")),
            "{text}"
        );
    }
}
